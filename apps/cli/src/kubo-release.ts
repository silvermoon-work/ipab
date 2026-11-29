// Reviewed from https://api.github.com/repos/ipfs/kubo/releases/tags/v0.43.2.
// The full asset name binds each SHA-256 to a version, OS, architecture and format.
export const KUBO_VERSION = "0.43.2";
export const releaseDigests: Readonly<Record<string, string>> = {
  "kubo_v0.43.2_darwin-amd64.tar.gz":
    "134fd3c2923936ff0b725986a86123d7d735fc6847cfc0f9a14881207f03a169",
  "kubo_v0.43.2_darwin-arm64.tar.gz":
    "62a0d2cdfdc831bb9e21b89d8d6c7cd1f3187ab42efc8a359482e7d9be75679a",
  "kubo_v0.43.2_linux-amd64.tar.gz":
    "94b3199660350530438be8bebf51e1e995d0bfae57184294c2f35b9a128378ca",
  "kubo_v0.43.2_linux-arm64.tar.gz":
    "5a9115f2d2ce64c60c3a9d0743c3e47d723bcd9b0fff76af730eab0b49c0be62",
  "kubo_v0.43.2_windows-amd64.zip":
    "cca66dedb6bd80d5d6c7ca6b08e574f3a9c74a0f7057f8ddf18f2bb7b073f59f",
  "kubo_v0.43.2_windows-arm64.zip":
    "7607e6f884fe4d4a4e2ebf8c76b58ca8ddb9c3b1cb84dddc29a799f7b99c4266",
};
