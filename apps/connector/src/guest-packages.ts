/**
 * The Ubuntu packages every agent image unpacks beside Node: git and the libraries its HTTPS remote
 * needs that the NVX release's Ubuntu layer (26.04, `amd64`) doesn't hold. Each is pinned by its
 * archive path and SHA-256, downloaded by the host and checked before a guest unpacks it, so an
 * image is the same wherever it is built. Regenerated with the layer: the packages its manifest
 * lists are left out, and the rest of git's runtime dependencies come from the release's pockets.
 */
export type GuestPackage = {
	name: string;
	version: string;
	path: string;
	sha256: string;
	/**
	 * The snapshot of the archive it is fetched from when neither the archive nor Launchpad has it,
	 * where that is earlier than `UBUNTU_SNAPSHOT`: a version superseded before then.
	 */
	snapshot?: string;
	/**
	 * For a version the archive has removed (an update superseded it), the number under which
	 * Launchpad's librarian keeps its file (`LAUNCHPAD_LIBRARIAN`), where `LAUNCHPAD_FILES` redirects.
	 * It is fetched from there first. The SHA-256 pin holds it as it holds every source.
	 */
	librarian?: number;
};

export const GUEST_PACKAGES: readonly GuestPackage[] = [
	{
		name: "git",
		version: "1:2.53.0-1ubuntu1.1",
		path: "pool/main/g/git/git_2.53.0-1ubuntu1.1_amd64.deb",
		sha256: "5d3bbbb8e5bee7ddeb1d023b9a9d2063633e30c3ec404fd1d75136d9c6e48603",
		librarian: 881365102,
	},
	{
		name: "curl",
		version: "8.18.0-1ubuntu2.8",
		path: "pool/main/c/curl/curl_8.18.0-1ubuntu2.8_amd64.deb",
		sha256: "2c418a61d7165d0cde01d9cb05ae025cc41fc75ef6d3f095996bd045ba0945dc",
	},
	{
		name: "libcurl4t64",
		version: "8.18.0-1ubuntu2.8",
		path: "pool/main/c/curl/libcurl4t64_8.18.0-1ubuntu2.8_amd64.deb",
		sha256: "7c0b37592f83a629cc22f0c98effa176da9edbd6d77b3f38184a9d0ddc5e0266",
	},
	{
		name: "libldap-common",
		version: "2.6.10+dfsg-1ubuntu5",
		path: "pool/main/o/openldap/libldap-common_2.6.10+dfsg-1ubuntu5_all.deb",
		sha256: "919b209f5040c1dca1d9c3912521e4bc476028c2e16905ab09347004a599a722",
	},
	{
		name: "libcurl3t64-gnutls",
		version: "8.18.0-1ubuntu2.8",
		path: "pool/main/c/curl/libcurl3t64-gnutls_8.18.0-1ubuntu2.8_amd64.deb",
		sha256: "8db913e1fa5a694ca6ba7b828bd18c5204e6853ac07fe7ed9c6e1f94e3444d8e",
	},
	{
		name: "libbrotli1",
		version: "1.2.0-3ubuntu0.1",
		path: "pool/main/b/brotli/libbrotli1_1.2.0-3ubuntu0.1_amd64.deb",
		sha256: "bedeef1cf3268f90338c411cdb0a45b224d0660fd2240f310f380316c8244606",
	},
	{
		name: "libgnutls30t64",
		version: "3.8.12-2ubuntu1.1",
		path: "pool/main/g/gnutls28/libgnutls30t64_3.8.12-2ubuntu1.1_amd64.deb",
		sha256: "b08d4e2842cd53dbe1565a46bd11d6f7ecb36bc08b236802ae4da744cae9f691",
	},
	{
		name: "libgssapi-krb5-2",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libgssapi-krb5-2_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "7642d15f6b5271aad1d5cdb808a7de789ebdebf00d089a661fed5646525926ca",
	},
	{
		name: "libk5crypto3",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libk5crypto3_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "97e66520676a212fb6a3f0a9c3b1a8af998e056d99147b4c58e64d922653e745",
	},
	{
		name: "libkeyutils1",
		version: "1.6.3-6ubuntu3",
		path: "pool/main/k/keyutils/libkeyutils1_1.6.3-6ubuntu3_amd64.deb",
		sha256: "ea7d3cc642ffe2459c35a85c894f80e92499b9eba13bdcb225e0aa751c0970be",
	},
	{
		name: "libkrb5-3",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libkrb5-3_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "afbdb83f74296168ff6305ca27b00f7fc5c37f9a3c78eea040d2b8aa38ae73cd",
	},
	{
		name: "libkrb5support0",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libkrb5support0_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "927163c6408e694844f42e570130bbeef18f428c4ed146fd0f6da4f2abcae7f3",
	},
	{
		name: "libldap2",
		version: "2.6.10+dfsg-1ubuntu5",
		path: "pool/main/o/openldap/libldap2_2.6.10+dfsg-1ubuntu5_amd64.deb",
		sha256: "8d3a361e8655a0ff4a390243059949fa6f22d42d0e266f58b57c124eb21d2993",
	},
	{
		name: "libnghttp2-14",
		version: "1.68.0-2ubuntu0.2",
		path: "pool/main/n/nghttp2/libnghttp2-14_1.68.0-2ubuntu0.2_amd64.deb",
		sha256: "9c92ca4435998b7981cf81f957177b71079563b022c282a4b8b7829113a5d08e",
		librarian: 867039387,
	},
	{
		name: "libpsl5t64",
		version: "0.21.2-1.1build2",
		path: "pool/main/libp/libpsl/libpsl5t64_0.21.2-1.1build2_amd64.deb",
		sha256: "1ae62705714f660ecdfd70273fce5b226b6cb7b9fe53776531799093edc99774",
	},
	{
		name: "librtmp1",
		version: "2.4+20151223.gitfa8646d.1-3",
		path: "pool/main/r/rtmpdump/librtmp1_2.4+20151223.gitfa8646d.1-3_amd64.deb",
		sha256: "77cbd0ddf7e7487079ec300ff7751322de5e7d67f0f46749591b78ff1442cbe8",
	},
	{
		name: "libsasl2-2",
		version: "2.1.28+dfsg1-9ubuntu3",
		path: "pool/main/c/cyrus-sasl2/libsasl2-2_2.1.28+dfsg1-9ubuntu3_amd64.deb",
		sha256: "11b9b2ce6702d86dd3dea60e08bd15255d7fd9545431a9e555eec47770404de0",
	},
	{
		name: "libsasl2-modules-db",
		version: "2.1.28+dfsg1-9ubuntu3",
		path: "pool/main/c/cyrus-sasl2/libsasl2-modules-db_2.1.28+dfsg1-9ubuntu3_amd64.deb",
		sha256: "1de7b83844537091315210afb466ff2cd022874db5a6a785ce06b41bd3507eb3",
	},
	{
		name: "libssh2-1t64",
		version: "1.11.1-1ubuntu0.26.04.4",
		path: "pool/main/libs/libssh2/libssh2-1t64_1.11.1-1ubuntu0.26.04.4_amd64.deb",
		sha256: "bb3e334dc885d124d38cd4350f1cb4606c03ce58e9f53dc51a84c2c8d11c84e1",
	},
	{
		name: "libnettle8t64",
		version: "3.10.2-1",
		path: "pool/main/n/nettle/libnettle8t64_3.10.2-1_amd64.deb",
		sha256: "83a2a924c11759a2ed6e6f98f456d28e1b026974ce9e6e7ef12c9ac43b2d543e",
	},
	{
		name: "libhogweed6t64",
		version: "3.10.2-1",
		path: "pool/main/n/nettle/libhogweed6t64_3.10.2-1_amd64.deb",
		sha256: "1c8c808ab24ff3018ac886e3f311edee0f2d4d97d12d3908be52343e89807046",
	},
	{
		name: "libp11-kit0",
		version: "0.26.2-2",
		path: "pool/main/p/p11-kit/libp11-kit0_0.26.2-2_amd64.deb",
		sha256: "e70d3422e24b267293215134458f340944bf10e92b27147594c69a7dd2823089",
	},
	{
		name: "libtasn1-6",
		version: "4.21.0-2",
		path: "pool/main/libt/libtasn1-6/libtasn1-6_4.21.0-2_amd64.deb",
		sha256: "59c74951324ead0ff77ab945d561feb1b21bc189b793600b8e2b7cf4d39b1ee5",
	},
	{
		name: "libffi8",
		version: "3.5.2-4",
		path: "pool/main/libf/libffi/libffi8_3.5.2-4_amd64.deb",
		sha256: "4a7423124bbd459c0aa38b7389ec7802fa6899654767a95fc27de70967fedd48",
	},
	{
		name: "libexpat1",
		version: "2.7.4-1ubuntu0.3",
		path: "pool/main/e/expat/libexpat1_2.7.4-1ubuntu0.3_amd64.deb",
		sha256: "9204c4d870591e984903b3ebb78c5b1bcd684f3722acc014d5b59df4cf78b55e",
		librarian: 886241186,
	},
];

/**
 * What an image's build unpacks in its own guest, and nowhere else: erofs-utils, which unpacks the
 * NVX release's Ubuntu layer and makes the image's layer, with the libraries it needs beyond the
 * layer's.
 */
export const BUILD_PACKAGES: readonly GuestPackage[] = [
	{
		name: "erofs-utils",
		version: "1.9.1-1",
		path: "pool/universe/e/erofs-utils/erofs-utils_1.9.1-1_amd64.deb",
		sha256: "e06b009c4e53e6cbb848ac98dd2d1862eaa3daa1a63e4e860e59f482acf616b5",
	},
	{
		name: "libcurl4t64",
		version: "8.18.0-1ubuntu2.8",
		path: "pool/main/c/curl/libcurl4t64_8.18.0-1ubuntu2.8_amd64.deb",
		sha256: "7c0b37592f83a629cc22f0c98effa176da9edbd6d77b3f38184a9d0ddc5e0266",
	},
	{
		name: "libbrotli1",
		version: "1.2.0-3ubuntu0.1",
		path: "pool/main/b/brotli/libbrotli1_1.2.0-3ubuntu0.1_amd64.deb",
		sha256: "bedeef1cf3268f90338c411cdb0a45b224d0660fd2240f310f380316c8244606",
	},
	{
		name: "libgssapi-krb5-2",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libgssapi-krb5-2_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "7642d15f6b5271aad1d5cdb808a7de789ebdebf00d089a661fed5646525926ca",
	},
	{
		name: "libkrb5-3",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libkrb5-3_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "afbdb83f74296168ff6305ca27b00f7fc5c37f9a3c78eea040d2b8aa38ae73cd",
	},
	{
		name: "libkrb5support0",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libkrb5support0_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "927163c6408e694844f42e570130bbeef18f428c4ed146fd0f6da4f2abcae7f3",
	},
	{
		name: "libk5crypto3",
		version: "1.22.1-2ubuntu4.3",
		path: "pool/main/k/krb5/libk5crypto3_1.22.1-2ubuntu4.3_amd64.deb",
		sha256: "97e66520676a212fb6a3f0a9c3b1a8af998e056d99147b4c58e64d922653e745",
	},
	{
		name: "libkeyutils1",
		version: "1.6.3-6ubuntu3",
		path: "pool/main/k/keyutils/libkeyutils1_1.6.3-6ubuntu3_amd64.deb",
		sha256: "ea7d3cc642ffe2459c35a85c894f80e92499b9eba13bdcb225e0aa751c0970be",
	},
	{
		name: "libldap2",
		version: "2.6.10+dfsg-1ubuntu5",
		path: "pool/main/o/openldap/libldap2_2.6.10+dfsg-1ubuntu5_amd64.deb",
		sha256: "8d3a361e8655a0ff4a390243059949fa6f22d42d0e266f58b57c124eb21d2993",
	},
	{
		name: "libsasl2-2",
		version: "2.1.28+dfsg1-9ubuntu3",
		path: "pool/main/c/cyrus-sasl2/libsasl2-2_2.1.28+dfsg1-9ubuntu3_amd64.deb",
		sha256: "11b9b2ce6702d86dd3dea60e08bd15255d7fd9545431a9e555eec47770404de0",
	},
	{
		name: "libsasl2-modules-db",
		version: "2.1.28+dfsg1-9ubuntu3",
		path: "pool/main/c/cyrus-sasl2/libsasl2-modules-db_2.1.28+dfsg1-9ubuntu3_amd64.deb",
		sha256: "1de7b83844537091315210afb466ff2cd022874db5a6a785ce06b41bd3507eb3",
	},
	{
		name: "libldap-common",
		version: "2.6.10+dfsg-1ubuntu5",
		path: "pool/main/o/openldap/libldap-common_2.6.10+dfsg-1ubuntu5_all.deb",
		sha256: "919b209f5040c1dca1d9c3912521e4bc476028c2e16905ab09347004a599a722",
	},
	{
		name: "libnghttp2-14",
		version: "1.68.0-2ubuntu0.2",
		path: "pool/main/n/nghttp2/libnghttp2-14_1.68.0-2ubuntu0.2_amd64.deb",
		sha256: "9c92ca4435998b7981cf81f957177b71079563b022c282a4b8b7829113a5d08e",
		librarian: 867039387,
	},
	{
		name: "libpsl5t64",
		version: "0.21.2-1.1build2",
		path: "pool/main/libp/libpsl/libpsl5t64_0.21.2-1.1build2_amd64.deb",
		sha256: "1ae62705714f660ecdfd70273fce5b226b6cb7b9fe53776531799093edc99774",
	},
	{
		name: "librtmp1",
		version: "2.4+20151223.gitfa8646d.1-3",
		path: "pool/main/r/rtmpdump/librtmp1_2.4+20151223.gitfa8646d.1-3_amd64.deb",
		sha256: "77cbd0ddf7e7487079ec300ff7751322de5e7d67f0f46749591b78ff1442cbe8",
	},
	{
		name: "libgnutls30t64",
		version: "3.8.12-2ubuntu1.1",
		path: "pool/main/g/gnutls28/libgnutls30t64_3.8.12-2ubuntu1.1_amd64.deb",
		sha256: "b08d4e2842cd53dbe1565a46bd11d6f7ecb36bc08b236802ae4da744cae9f691",
	},
	{
		name: "libhogweed6t64",
		version: "3.10.2-1",
		path: "pool/main/n/nettle/libhogweed6t64_3.10.2-1_amd64.deb",
		sha256: "1c8c808ab24ff3018ac886e3f311edee0f2d4d97d12d3908be52343e89807046",
	},
	{
		name: "libnettle8t64",
		version: "3.10.2-1",
		path: "pool/main/n/nettle/libnettle8t64_3.10.2-1_amd64.deb",
		sha256: "83a2a924c11759a2ed6e6f98f456d28e1b026974ce9e6e7ef12c9ac43b2d543e",
	},
	{
		name: "libp11-kit0",
		version: "0.26.2-2",
		path: "pool/main/p/p11-kit/libp11-kit0_0.26.2-2_amd64.deb",
		sha256: "e70d3422e24b267293215134458f340944bf10e92b27147594c69a7dd2823089",
	},
	{
		name: "libffi8",
		version: "3.5.2-4",
		path: "pool/main/libf/libffi/libffi8_3.5.2-4_amd64.deb",
		sha256: "4a7423124bbd459c0aa38b7389ec7802fa6899654767a95fc27de70967fedd48",
	},
	{
		name: "libtasn1-6",
		version: "4.21.0-2",
		path: "pool/main/libt/libtasn1-6/libtasn1-6_4.21.0-2_amd64.deb",
		sha256: "59c74951324ead0ff77ab945d561feb1b21bc189b793600b8e2b7cf4d39b1ee5",
	},
	{
		name: "libssh2-1t64",
		version: "1.11.1-1ubuntu0.26.04.4",
		path: "pool/main/libs/libssh2/libssh2-1t64_1.11.1-1ubuntu0.26.04.4_amd64.deb",
		sha256: "bb3e334dc885d124d38cd4350f1cb4606c03ce58e9f53dc51a84c2c8d11c84e1",
	},
	{
		name: "libdeflate0",
		version: "1.23-2ubuntu1",
		path: "pool/main/libd/libdeflate/libdeflate0_1.23-2ubuntu1_amd64.deb",
		sha256: "40ee517cffd3730405be6ae30826533bec0ddf8773bb7ac2cccd22a57acafc25",
	},
	{
		name: "libjson-c5",
		version: "0.18+ds-3",
		path: "pool/main/j/json-c/libjson-c5_0.18+ds-3_amd64.deb",
		sha256: "a19fa7f6504920f13e5fd291cf3c626d7201a48a0d80fde7cdac34f95306d352",
	},
	{
		name: "libxml2-16",
		version: "2.15.2+dfsg-0.1ubuntu0.3",
		path: "pool/main/libx/libxml2/libxml2-16_2.15.2+dfsg-0.1ubuntu0.3_amd64.deb",
		sha256: "e82ce35fd61483c1febf83232e76e54a296a6a78391983a24a904ff640b75c09",
	},
];

/**
 * A C toolchain every agent image holds for its agents, as CI runners' and development containers'
 * base images do, for what builds native code at run time (a Rust crate's linking, node-gyp, a
 * Python wheel): gcc, g++, binutils, libc6-dev, make and pkg-config, with what they need that the
 * layer lacks. Unlike the packages above, they are unpacked into the image's own root, where apt
 * would put them, and recorded in its dpkg status. glibc's development packages are the layer's own
 * libc6's version, which the build checks.
 */
export const TOOLCHAIN_PACKAGES: readonly GuestPackage[] = [
	{
		name: "binutils",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/binutils_2.46-3ubuntu2.1_amd64.deb",
		sha256: "60dde2d336448d1902574fd0131851c5713831d343080d79b848b08697c31a39",
	},
	{
		name: "binutils-common",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/binutils-common_2.46-3ubuntu2.1_amd64.deb",
		sha256: "af6030bd325ee31d7104d093045d2584ea4d43971974b7e31d2566c8fbcc328e",
	},
	{
		name: "binutils-x86-64-linux-gnu",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/binutils-x86-64-linux-gnu_2.46-3ubuntu2.1_amd64.deb",
		sha256: "c835b531631dcd98d9589dfd15c439f1c292621cf4e63a61fd4bd507576c6ac2",
	},
	{
		name: "cpp",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/cpp_15.2.0-5ubuntu1_amd64.deb",
		sha256: "05a64873a18fb10d52ba2c8ee1fd0a605a974d75264d824ef2771c799f49ea63",
	},
	{
		name: "cpp-15",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/cpp-15_15.2.0-16ubuntu1_amd64.deb",
		sha256: "baacc9086e17c8cadc3603365e660f907bca483de4446e56e6f1bc25da4c02be",
	},
	{
		name: "cpp-15-x86-64-linux-gnu",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/cpp-15-x86-64-linux-gnu_15.2.0-16ubuntu1_amd64.deb",
		sha256: "1649aa71c45b047feda5b9ca303c94799bdba5befa5c9de9735cbfc59c3ef93f",
	},
	{
		name: "cpp-x86-64-linux-gnu",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/cpp-x86-64-linux-gnu_15.2.0-5ubuntu1_amd64.deb",
		sha256: "18b35148f64d0bb17b5c34efa6bdeefa4df9ca122ba12130f7245bccd65a950a",
	},
	{
		name: "g++",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/g++_15.2.0-5ubuntu1_amd64.deb",
		sha256: "2be84461c2f47fd7ce2cfea2e35d775d0e30582879bf1c0e80a1c22f92a2cdac",
	},
	{
		name: "g++-15",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/g++-15_15.2.0-16ubuntu1_amd64.deb",
		sha256: "cb7771861d821e48d38253f2397217920d5cf8020ed9de8372a625d080dcc6be",
	},
	{
		name: "g++-15-x86-64-linux-gnu",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/g++-15-x86-64-linux-gnu_15.2.0-16ubuntu1_amd64.deb",
		sha256: "8673a23519f570b4a5b4a663a9ce3b0e2f0be50c7250ce7fdae19eb064c3d6aa",
	},
	{
		name: "g++-x86-64-linux-gnu",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/g++-x86-64-linux-gnu_15.2.0-5ubuntu1_amd64.deb",
		sha256: "45d8edc3e6775179bee9ecb0211727e3e8d53ee3caf4ddb2e1310ac28080053d",
	},
	{
		name: "gcc",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/gcc_15.2.0-5ubuntu1_amd64.deb",
		sha256: "d780844418b745c432a5d6c85f055625f37e27523b026baee0c87d386a0aab0a",
	},
	{
		name: "gcc-15",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/gcc-15_15.2.0-16ubuntu1_amd64.deb",
		sha256: "28da225c111d3ce9d230209cca24db46ec645f631f593f188bef718d8a1e4711",
	},
	{
		name: "gcc-15-base",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/gcc-15-base_15.2.0-16ubuntu1_amd64.deb",
		sha256: "5a302d705d562fb7e150415b00651c00fed58b633faadff0b332eac1b73fadb3",
	},
	{
		name: "gcc-15-x86-64-linux-gnu",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/gcc-15-x86-64-linux-gnu_15.2.0-16ubuntu1_amd64.deb",
		sha256: "df0e5375c9e981b18e396c2e9ec1e359f226576a9b94a311bf07603f3ca6023a",
	},
	{
		name: "gcc-x86-64-linux-gnu",
		version: "4:15.2.0-5ubuntu1",
		path: "pool/main/g/gcc-defaults/gcc-x86-64-linux-gnu_15.2.0-5ubuntu1_amd64.deb",
		sha256: "7393f33be5584941bcfbd03a25901058c708046ee5dded01c21d56652a2d0eb7",
	},
	{
		name: "libasan8",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libasan8_16-20260322-1ubuntu1_amd64.deb",
		sha256: "d59b3a851c0b58759e9f940fa407f68a6ef46401381e5389c74e5ded5419262d",
	},
	{
		name: "libatomic1",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libatomic1_16-20260322-1ubuntu1_amd64.deb",
		sha256: "82fa61135e7154d7958feaa91ec1808a688eb1e0e06822ab35e99e2480feb148",
	},
	{
		name: "libbinutils",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/libbinutils_2.46-3ubuntu2.1_amd64.deb",
		sha256: "eb5234bbafd976439625847599d48e7d3565827c5789df0b8f2581935acceadd",
	},
	{
		name: "libc-dev-bin",
		version: "2.43-2ubuntu2.3",
		path: "pool/main/g/glibc/libc-dev-bin_2.43-2ubuntu2.3_amd64.deb",
		sha256: "c3a76666e9831f02dcd594a8edb0105126a8e780889fb9659ab0610525844a4a",
		snapshot: "20260815T120000Z",
		librarian: 870618721,
	},
	{
		name: "libc6-dev",
		version: "2.43-2ubuntu2.3",
		path: "pool/main/g/glibc/libc6-dev_2.43-2ubuntu2.3_amd64.deb",
		sha256: "f48da8b7bae5c05106034d54bf6c8ea2a54654f52e11bd75dc2b991d2ef24a49",
		snapshot: "20260815T120000Z",
		librarian: 870618724,
	},
	{
		name: "libcc1-0",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libcc1-0_16-20260322-1ubuntu1_amd64.deb",
		sha256: "484ac5fd30a19bfade8db336fe70f3c046beccd1c9a9ac327fcd89d29dd5a125",
	},
	{
		name: "libctf-nobfd0",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/libctf-nobfd0_2.46-3ubuntu2.1_amd64.deb",
		sha256: "6d1a94d368db3a4115dd5ac73acb20f6eb1a57512e94212af5a5dc38dced96d7",
	},
	{
		name: "libctf0",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/libctf0_2.46-3ubuntu2.1_amd64.deb",
		sha256: "535672ba2974dd032b45de79ba8fc0cfcb4c7e3ab51d94f9844b24af23f3ac3e",
	},
	{
		name: "libgcc-15-dev",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/libgcc-15-dev_15.2.0-16ubuntu1_amd64.deb",
		sha256: "32fa5bde1891f46fd4f422e466c863fb78e834b634e1aa08211c8eea68870af5",
	},
	{
		name: "libgomp1",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libgomp1_16-20260322-1ubuntu1_amd64.deb",
		sha256: "add19738c63794d2aa9ac529d3b8aebe2e88980faecb6c1c59f07aefd6c3c314",
	},
	{
		name: "libgprofng0",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/libgprofng0_2.46-3ubuntu2.1_amd64.deb",
		sha256: "ea050a9be3a97dc3687706cb9e64364dcf88a026b18f9b1f9f8f99fa8f9525c1",
	},
	{
		name: "libhwasan0",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libhwasan0_16-20260322-1ubuntu1_amd64.deb",
		sha256: "6bd25c936289463c6472290d3b4377edf8dd4f5e3a07f356fb0adf2de04a8055",
	},
	{
		name: "libisl23",
		version: "0.27-1build1",
		path: "pool/main/i/isl/libisl23_0.27-1build1_amd64.deb",
		sha256: "02ea5de2ab6ddba978606ad58647bf6371ea68c0ed63aa5d6d0d3b8c1fe77ea3",
	},
	{
		name: "libitm1",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libitm1_16-20260322-1ubuntu1_amd64.deb",
		sha256: "ef841c269b5e9f324e38b1069f712a13c29237051f037847d1de79441dc3a9a2",
	},
	{
		name: "libjansson4",
		version: "2.14-2build4",
		path: "pool/main/j/jansson/libjansson4_2.14-2build4_amd64.deb",
		sha256: "1dc986ac3cf112384919d1a339a952e8a86bede9890a4489c016fdc266a036ca",
	},
	{
		name: "liblsan0",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/liblsan0_16-20260322-1ubuntu1_amd64.deb",
		sha256: "c90895d3b6cd164fcb54def68c7dff74419f869c837fa607e3f54c1a0e742263",
	},
	{
		name: "libmpc3",
		version: "1.3.1-3",
		path: "pool/main/m/mpclib3/libmpc3_1.3.1-3_amd64.deb",
		sha256: "a95c75b486f26fe8b140a632fd9e2883b7e2efc21f7586e155d27d2d2ff0ddc0",
	},
	{
		name: "libmpfr6",
		version: "4.2.2-3",
		path: "pool/main/m/mpfr4/libmpfr6_4.2.2-3_amd64.deb",
		sha256: "74defa71b7f81d66b103afccfce750ad356976696b40c96c846ddc956fcfe937",
	},
	{
		name: "libpkgconf7",
		version: "2.5.1-4",
		path: "pool/main/p/pkgconf/libpkgconf7_2.5.1-4_amd64.deb",
		sha256: "353f622f6432a3d65bedd3c23e0af98c2c438650b497b355772a56a05ebf7dd0",
	},
	{
		name: "libquadmath0",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libquadmath0_16-20260322-1ubuntu1_amd64.deb",
		sha256: "420e777fef436f397a85ddedde53fbb44f92c7ca8e87d581f9d86573859e1aa4",
	},
	{
		name: "libsframe3",
		version: "2.46-3ubuntu2.1",
		path: "pool/main/b/binutils/libsframe3_2.46-3ubuntu2.1_amd64.deb",
		sha256: "7b5db6d895e16eaae240210781c239a74cb0199899e055eb5cefce7d9e0429d0",
	},
	{
		name: "libstdc++-15-dev",
		version: "15.2.0-16ubuntu1",
		path: "pool/main/g/gcc-15/libstdc++-15-dev_15.2.0-16ubuntu1_amd64.deb",
		sha256: "9a400597b1db45cf51238c9eb556e211ec092d363cfb7ebebac627750ba56433",
	},
	{
		name: "libtsan2",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libtsan2_16-20260322-1ubuntu1_amd64.deb",
		sha256: "95b7a9b63096840cb960562d190a802a541055366eb4bc756c763d7de6e174d8",
	},
	{
		name: "libubsan1",
		version: "16-20260322-1ubuntu1",
		path: "pool/main/g/gcc-16/libubsan1_16-20260322-1ubuntu1_amd64.deb",
		sha256: "cde09806b1b60d0ab8ab96033177cb21a0290333a946f25572de8f72b4403695",
	},
	{
		name: "linux-libc-dev",
		version: "7.0.0-44.44",
		path: "pool/main/l/linux/linux-libc-dev_7.0.0-44.44_amd64.deb",
		sha256: "b1bd69037483894be260e934503e8c99debebb6d622e3d5010e79fea4108ee43",
	},
	{
		name: "make",
		version: "4.4.1-3",
		path: "pool/main/m/make-dfsg/make_4.4.1-3_amd64.deb",
		sha256: "a86f39d57a32b7c919c0ad721fc2f17ab533a42fda348c8d81a4eea1577a014f",
	},
	{
		name: "pkg-config",
		version: "2.5.1-4",
		path: "pool/main/p/pkgconf/pkg-config_2.5.1-4_amd64.deb",
		sha256: "0ec36b7cce8fa2072260020a42d2b77ddc31b2eba606356ccc4120f4caddb805",
	},
	{
		name: "pkgconf",
		version: "2.5.1-4",
		path: "pool/main/p/pkgconf/pkgconf_2.5.1-4_amd64.deb",
		sha256: "9d23ccd2a24d8618ca8bc7f1e14e1d02b9632854d69c82b6f8753dc5c1a98b16",
	},
	{
		name: "pkgconf-bin",
		version: "2.5.1-4",
		path: "pool/main/p/pkgconf/pkgconf-bin_2.5.1-4_amd64.deb",
		sha256: "9690471f395b6652f2cd8962334b9400e26a10daf4af7bf2f2c1a0325c193f0b",
	},
	{
		name: "rpcsvc-proto",
		version: "1.4.3-1build1",
		path: "pool/main/r/rpcsvc-proto/rpcsvc-proto_1.4.3-1build1_amd64.deb",
		sha256: "d7102b9d3fd35fd7a66d94ba0765a9c8e87b2b80e3633ef4af401dd0c952bafd",
	},
];

/** Where the packages are downloaded from. */
export const UBUNTU_ARCHIVE = "https://archive.ubuntu.com/ubuntu/";

/**
 * Where a package is downloaded from once the archive has removed it, as it does an update's
 * version when a newer one supersedes it: Launchpad, which keeps every file the archive published
 * (`+files/<file>` leads to its copy in Launchpad's librarian).
 */
export const LAUNCHPAD_FILES = "https://launchpad.net/ubuntu/+archive/primary/+files/";

/**
 * Where a package is downloaded from when neither has it: the archive as it was at
 * `UBUNTU_SNAPSHOT`, when every package here but those naming an earlier `snapshot` was in it. The
 * snapshot service often answers 503 under load, so it is tried last. The SHA-256
 * pins hold whichever answers.
 */
export const UBUNTU_SNAPSHOT_ARCHIVE = "https://snapshot.ubuntu.com/ubuntu/";
export const UBUNTU_SNAPSHOT = "20261130T000000Z";

/**
 * Where Launchpad's librarian keeps the files `LAUNCHPAD_FILES` redirects to, each under a number
 * of its own: what it keeps there stays, as the archive's pool doesn't.
 */
export const LAUNCHPAD_LIBRARIAN = "https://launchpadlibrarian.net/";

/**
 * Where `item` is downloaded from: the archive, then Launchpad, then the archive's snapshot; one
 * the archive has removed, from Launchpad's librarian first (`librarian`), as neither the archive's
 * 404 nor Launchpad's redirect (about 12 s, and what answered 502 when Launchpad failed) need
 * stand in the way.
 */
export function packageSources(item: GuestPackage): string[] {
	let file = item.path.slice(item.path.lastIndexOf("/") + 1);
	return [
		...item.librarian === undefined ? [] : [`${LAUNCHPAD_LIBRARIAN}${item.librarian}/${file}`],
		UBUNTU_ARCHIVE + item.path,
		LAUNCHPAD_FILES + file,
		`${UBUNTU_SNAPSHOT_ARCHIVE}${item.snapshot ?? UBUNTU_SNAPSHOT}/${item.path}`,
	];
}
