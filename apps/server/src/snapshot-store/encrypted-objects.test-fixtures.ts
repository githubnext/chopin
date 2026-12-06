/** Objects the snapshot engine wrote encrypted, for tests of how Chopin reads them. */

/**
 * Written by the snapshot engine itself (Atomic #7278 at 2fd18ca0ea, `encryptSnapshotPayload` and
 * `keyedDataObjectKey`), from this data key: what Chopin must read as the engine wrote it.
 */
export const ENGINE = {
	key: "030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dc",
	keyId: "7fba419e055bd3d2",
	manifestKey: "manifests/snap-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json",
	manifestSha256: "0a421da863cc5e152031b2bff63ec48cb98d968e7df38a5f7e3d9b8efd476192",
	manifest:
		'{"snapshotId":"snap-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","blobs":["data/sha256/ab/abcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"],"diff":{"chunks":[{"dataKey":"data/sha256/12/1233333333333333333333333333333333333333333333333333333333333333"}]}}',
	envelope:
		"QVRFTkMyAAB/ukGeBVvT0iakbyrSCn/BVN3/Yq7CJ8WLpE1xuuKyvacsTsu3gubQipv0DCb5h8Q5VOjcWlhcgWoFLNsv78dXShY67rKDBR6B3qi6i9LS36bO3zQgxuExUCzN5PFfj4i23dIvi01FSj58Xx9Edj9gW8iBNU2RwiUtr/pH4f5Bfcrekw1hn3giMj2wE4O6s/ikgO/lHX9+c/GBdcDSCi+lQ3dbCmIuVYn6Sff9aaQhCGpO88k88zGt/+APJt7vzQu2LzvOpuEBjTEUARcDOx9iEgvSJvANYQ/RnJ/JH32ZD4uwXCeAqfPH2IBgymSM3IY76FPHpydrcCaJjbyNI5Dt/LEo+qPgNLZhgKeayHRsIaDeeZhZVjXyVMPAsvVw9KMXQW9BOKFsvA==",
	keyed: {
		"data/sha256/ab/abcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc":
			"data/keyed/dc/dc8a932052097138c308c3b82e75307ae36c535102086dc1508a8a5a1e5d6f76",
		"data/sha256/12/1233333333333333333333333333333333333333333333333333333333333333":
			"data/keyed/ac/ac48a0d54db0b749006cdb2f34a4c4e01559553033a9f74b4bc0569026591828",
	},
};
