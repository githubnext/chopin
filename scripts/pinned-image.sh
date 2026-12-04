#!/usr/bin/env bash
# A container image pinned by its digest, into this runner's Docker, checked by its ID.
#
#   pinned-image.sh pull <image> <ids> <archive>   pull it by digest, check it, save it to <archive>
#   pinned-image.sh load <image> <ids> <archive>   load <archive> where there is one, check it, and
#                                                  pull it by digest where there is none or it isn't
#
# <image> is name:tag@sha256:digest; it ends up tagged name:tag, as compose and the scripts name it.
# <ids> are the IDs `docker image inspect --format '{{.Id}}'` may give the image, space-separated:
# the digest of its index under Docker's containerd image store, which the runners use, and its
# linux/amd64 config digest under the classic one. An archive that loads as anything else (a cache
# entry under the right key holding another image) is discarded, and the image pulled instead.
#
# A pull tries Google's mirror of Docker Hub, then Docker Hub, at once, in each of a few rounds a
# little later each (PINNED_IMAGE_WAITS, in seconds), so a 429 from one fails over to the other.
# DOCKER names the docker to run, for the tests.
set -euo pipefail

docker=${DOCKER:-docker}
read -r -a waits <<<"${PINNED_IMAGE_WAITS:-0 10 30 60}"

usage() {
	echo "Usage: $0 pull|load name:tag@sha256:digest '<ids>' <archive>" >&2
	exit 2
}

[ $# -eq 4 ] || usage
mode=$1 image=$2 ids=$3 archive=$4
case "$image" in
	*:*@sha256:*) ;;
	*) echo "$image isn't pinned by its digest (name:tag@sha256:digest)." >&2; exit 2 ;;
esac
[ -n "$ids" ] || usage

name=${image%@*}
digest=${image##*@}
repository=${name%:*}
case "$repository" in
	*/*) hub=$repository ;;
	*) hub=library/$repository ;;
esac

# The ID Docker gives `name` now, or nothing where it has none.
id_of() {
	"$docker" image inspect --format '{{.Id}}' "$name" 2>/dev/null || true
}

# Whether `name` is the pinned image.
pinned() {
	local id
	id=$(id_of)
	for each in $ids; do
		[ "$id" = "$each" ] && return 0
	done
	return 1
}

pull() {
	local round=0
	for wait in "${waits[@]}"; do
		round=$((round + 1))
		sleep "$wait"
		for source in "mirror.gcr.io/$hub@$digest" "docker.io/$hub@$digest"; do
			if "$docker" pull --quiet "$source" >/dev/null; then
				"$docker" tag "$source" "$name"
				if pinned; then
					echo "Pulled $image from ${source%%/*}."
					return 0
				fi
				echo "$source pulled as $(id_of), not the pinned image." >&2
				return 1
			fi
			echo "Couldn't pull $source (round $round of ${#waits[@]})." >&2
		done
	done
	echo "Couldn't pull $image from Google's mirror of Docker Hub or from Docker Hub." >&2
	return 1
}

case "$mode" in
	pull)
		pull
		mkdir -p "$(dirname "$archive")"
		"$docker" save --output "$archive" "$name"
		;;
	load)
		if [ -f "$archive" ]; then
			# Only the archive may give the name: one Docker had before would pass for it.
			"$docker" rmi --force "$name" >/dev/null 2>&1 || true
			"$docker" load --quiet --input "$archive" >/dev/null
			if pinned; then
				echo "Loaded $image from its saved archive."
				exit 0
			fi
			echo "The saved archive of $image loaded as $(id_of), not the pinned image: discarding it, and pulling it by its digest." >&2
			"$docker" rmi --force "$name" >/dev/null 2>&1 || true
			rm -f "$archive"
		else
			echo "No saved archive of $image (its cache entry is gone): pulling it by its digest." >&2
		fi
		pull
		;;
	*)
		usage
		;;
esac
