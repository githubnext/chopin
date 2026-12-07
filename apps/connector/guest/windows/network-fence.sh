# shellcheck shell=bash disable=SC2154
# The network device of the guest that convert-guest.sh boots, and its firewall. convert-guest.sh sources this file.
#
# The device is fenced from its creation until it is gone: nothing from it reaches this machine or goes on, in IPv4 or
# IPv6. Only for the activation does the guest also get TCP 1688 to Azure's KMS (the grant), with forwarding on. Taking
# the grant away is checked: a rule, address or forwarding setting that can't be shown gone counts as still there.
# The fence goes only once the device is shown gone and no grant is left.
#
# The VMMs, which run as an unprivileged user, own the device, so they open it with no capability; and that user's own
# sockets reach no network, in IPv4 or IPv6, from before the first VMM starts until no process of the user is left (the
# owner fence). The guest's traffic isn't theirs: it arrives on the device and is forwarded, as the fence and the grant
# say, so the owner fence leaves the activation alone.
#
# The caller sets, before calling: tap (the device's name), egress (the interface toward Azure's KMS), host_ip and guest_ip (the
# activation's /30 between this machine and the guest), kms_addresses, ipv6 (1 when this machine has IPv6), vmm_uid
# (the VMMs' user), and run_tag (this conversion's own name for its rules, which it removes and no other).
# Each function prints what went wrong on stderr and returns non-zero; the caller decides whether that fails the run.

fenced="" granted="" forwarding="" owner_fenced=""

fence_deny_rules() { printf '%s\n' "INPUT -i $tap -j DROP" "FORWARD -i $tap -j DROP"; }
fence_grant_rules() {
  printf '%s\n' "FORWARD -i $egress -o $tap -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT" \
    "FORWARD -i $tap -o $egress -s $guest_ip -d $(IFS=,; echo "${kms_addresses[*]}") -p tcp --dport 1688 -j ACCEPT"
}
fence_grant_nat() { echo "POSTROUTING -o $egress -s $guest_ip -p tcp --dport 1688 -j MASQUERADE"; }
owner_fence_rule() { echo "OUTPUT -m owner --uid-owner $vmm_uid -m comment --comment $run_tag -j DROP"; }

# Makes the device, turns IPv6 off on it, puts its deny rules in, and only then brings it up.
fence_up() {
  ip tuntap add "$tap" mode tap user "$vmm_uid" || return 1
  fenced=1
  if [[ -n "$ipv6" ]]; then sysctl -qw "net.ipv6.conf.$tap.disable_ipv6=1" || return 1; fi
  local rule
  while read -ra rule; do
    iptables -w -I "${rule[@]}" || return 1
    if [[ -n "$ipv6" ]]; then ip6tables -w -I "${rule[@]}" || return 1; fi
  done < <(fence_deny_rules)
  ip link set "$tap" up
}

# Succeeds when the deny rules are all in place: iptables -C succeeds only for a rule that is there.
fence_holds() {
  local rule
  while read -ra rule; do
    iptables -w -C "${rule[@]}" 2>/dev/null || { echo "convert-guest: the firewall rule '${rule[*]}' isn't in place." >&2; return 1; }
    if [[ -n "$ipv6" ]]; then
      ip6tables -w -C "${rule[@]}" 2>/dev/null || { echo "convert-guest: the IPv6 firewall rule '${rule[*]}' isn't in place." >&2; return 1; }
    fi
  done < <(fence_deny_rules)
}

# Gives the guest its way out to Azure's KMS: the grant's rules, the host's end of the /30, and forwarding.
grant_open() {
  forwarding="$(sysctl -n net.ipv4.ip_forward)" || return 1
  granted=1
  local rule
  while read -ra rule; do
    iptables -w -I "${rule[@]}" || return 1
  done < <(fence_grant_rules)
  read -ra rule < <(fence_grant_nat)
  iptables -w -t nat -I "${rule[@]}" || return 1
  ip addr add "$host_ip/30" dev "$tap" || return 1
  sysctl -qw net.ipv4.ip_forward=1
}

# Prints each rule of the listing on stdin that names the device, other than its deny rule, or that NATs the guest.
grant_left() {
  awk -v tap="$tap" -v guest="$guest_ip" -v deny="-A FORWARD -i $tap -j DROP" '
    $0 == deny { next }
    { for (i = 1; i < NF; i++) if ((($i == "-i" || $i == "-o") && $(i + 1) == tap) || ($i == "-s" && ($(i + 1) == guest || $(i + 1) == guest "/32"))) { print; next } }'
}

# Takes the grant away and checks it is gone: no rule of it in the listings, no address on the device, and forwarding as
# it was. Succeeds only when all of that is shown; otherwise the grant still counts as there.
grant_close() {
  [[ -n "$granted" ]] || return 0
  local rule left addresses
  while read -ra rule; do
    while iptables -w -D "${rule[@]}" 2>/dev/null; do :; done
  done < <(fence_grant_rules)
  read -ra rule < <(fence_grant_nat)
  while iptables -w -t nat -D "${rule[@]}" 2>/dev/null; do :; done
  ip addr flush dev "$tap" 2>/dev/null || true
  sysctl -qw net.ipv4.ip_forward="$forwarding" 2>/dev/null || true
  left="$(iptables -w -S FORWARD)" || { echo "convert-guest: couldn't list the FORWARD rules to check the activation's grant is gone." >&2; return 1; }
  left="$(grant_left <<<"$left")" || { echo "convert-guest: couldn't read the FORWARD rules to check the activation's grant is gone." >&2; return 1; }
  [[ -z "$left" ]] || { echo "convert-guest: the activation's firewall rules are still in place: $left" >&2; return 1; }
  left="$(iptables -w -t nat -S POSTROUTING)" || { echo "convert-guest: couldn't list the NAT rules to check the activation's grant is gone." >&2; return 1; }
  left="$(grant_left <<<"$left")" || { echo "convert-guest: couldn't read the NAT rules to check the activation's grant is gone." >&2; return 1; }
  [[ -z "$left" ]] || { echo "convert-guest: the activation's NAT rule is still in place: $left" >&2; return 1; }
  addresses="$(ip -o -4 addr show dev "$tap")" || { echo "convert-guest: couldn't list $tap's addresses." >&2; return 1; }
  [[ -z "$addresses" ]] || { echo "convert-guest: $tap still has an address: $addresses" >&2; return 1; }
  [[ "$(sysctl -n net.ipv4.ip_forward)" == "$forwarding" ]] ||
    { echo "convert-guest: couldn't set net.ipv4.ip_forward back to $forwarding." >&2; return 1; }
  granted=""
}

# Succeeds when the device is shown gone: deleted now, or absent from a listing of this machine's devices that worked and
# was read.
tap_gone() {
  ip link delete "$tap" 2>/dev/null && return 0
  local links listed
  links="$(ip -o link show)" || return 1
  listed="$(awk -F': ' -v tap="$tap" '{ sub(/@.*/, "", $2) } $2 == tap { found = 1 } END { print found ? "listed" : "absent" }' <<<"$links")" ||
    return 1
  [[ "$listed" == absent ]]
}

# Deletes the device and then its deny rules. The rules stay while the device can't be shown gone or a grant can't be
# shown withdrawn, and the message says what is left.
fence_down() {
  [[ -n "$fenced" ]] || return 0
  if ! tap_gone; then
    echo "convert-guest: network device $tap may still be there, so its firewall rules stay. Delete it (ip link delete $tap), then the rules that name it (iptables -S; ip6tables -S)." >&2
    return 1
  fi
  if [[ -n "$granted" ]]; then
    echo "convert-guest: the activation's grant couldn't be shown withdrawn, so $tap's firewall rules stay. Delete the rules that name $tap or $guest_ip (iptables -S; iptables -t nat -S), then the ones that drop it." >&2
    return 1
  fi
  local rule
  while read -ra rule; do
    while iptables -w -D "${rule[@]}" 2>/dev/null; do :; done
    if [[ -n "$ipv6" ]]; then while ip6tables -w -D "${rule[@]}" 2>/dev/null; do :; done; fi
  done < <(fence_deny_rules)
  fenced=""
}

# Drops every packet a process of the VMMs' user sends, in IPv4 and IPv6, and checks the rules are in place.
owner_fence_up() {
  local rule
  read -ra rule < <(owner_fence_rule)
  owner_fenced=1
  iptables -w -I "${rule[@]}" && iptables -w -C "${rule[@]}" || return 1
  if [[ -n "$ipv6" ]]; then ip6tables -w -I "${rule[@]}" && ip6tables -w -C "${rule[@]}" || return 1; fi
}

# Removes the owner fence, only once a listing of this machine's processes that worked shows none of the VMMs' user,
# and checks it is gone from rule listings that worked and were read; otherwise it stays, and the message says why.
owner_fence_down() {
  [[ -n "$owner_fenced" ]] || return 0
  local rule listing found family running=0
  pgrep -u "$vmm_uid" >/dev/null || running=$?
  if (( running != 1 )); then
    echo "convert-guest: processes of user $vmm_uid may still be running, so the rule that keeps them off the network stays: $(owner_fence_rule)." >&2
    return 1
  fi
  read -ra rule < <(owner_fence_rule)
  for family in iptables ${ipv6:+ip6tables}; do
    while "$family" -w -D "${rule[@]}" 2>/dev/null; do :; done
    listing="$("$family" -w -S OUTPUT)" || { echo "convert-guest: couldn't list $family's OUTPUT rules to check the VMMs' user's rule is gone." >&2; return 1; }
    found=0
    grep -qxF -- "-A $(owner_fence_rule)" <<<"$listing" || found=$?
    (( found == 1 )) || { echo "convert-guest: $family's rule that keeps user $vmm_uid off the network couldn't be shown removed: $(owner_fence_rule)." >&2; return 1; }
  done
  owner_fenced=""
}

# Holds lock file $1 for as long as this shell runs, or says another conversion holds it: the VMMs' user is one for
# every conversion, so two at once could take each other's protection away. The file is root's alone (mode 0600), so
# no other account can open it and hold the lock to stop conversions.
convert_lock() {
  local mask
  mask="$(umask)"
  umask 077
  exec {convert_lock_fd}>>"$1" || { umask "$mask"; return 1; }
  umask "$mask"
  chmod 0600 "$1" || return 1
  flock -n "$convert_lock_fd" ||
    { echo "convert-guest: another conversion is running on this machine (it holds $1). Run one at a time." >&2; return 1; }
}
