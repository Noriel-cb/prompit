// prompit_enginecatalog.ts
// The engines PROMPIT can fetch (updates step 3): the signed list of vetted llama.cpp builds, and the walls every entry
// must sit inside. Data and pure checks only; nothing here reads the disk or the network.
//
// Nothing here may import from prompit_server.ts: the layering only points DOWN.
//
// The rules (the engine Download brief and Planning's rulings G1 to G15, 25 November 2026):
//  - every figure a download is checked against is pinned HERE, in signed code: each archive's exact name, size and
//    SHA-256, its entry count and the bytes of all its files, and for each file PROMPIT keeps its path in the archive,
//    its size and SHA-256. Nothing is looked up at run time, and there is no "latest": a newer build arrives only with
//    a newer signed PROMPIT;
//  - only what llama-server and llama-fit-params need is kept: those two programs, every library, and the licence files
//    the archive carries (G3). llama-connect (llama.cpp's tunnel tool), ggml-rpc-server and the other programs are
//    never written to disk. Skipping them is safe only because the whole archive's SHA-256 is checked first;
//  - a link is never made from archive data (G2). The Linux archives hold soname links (libllama.so.1 ->
//    libllama.so.1.0.0) that the libraries need; each is pinned here by name and target, and PROMPIT makes them itself
//    after every file is checked. A link entry that is not pinned refuses the whole archive. Windows has none;
//  - the two hosts are github.com (the pinned address) and release-assets.githubusercontent.com (its one redirect),
//    both on 443, for the download child only (operator's approval, 25 November 2026 22:34Z);
//  - the three build types offered (operator's pick, 22:34Z): NVIDIA, general graphics (Vulkan), and no graphics card.
//
// How the pins were made (25 November 2026, in the cloud): tag b12611, the build the manual recommends (built
// 21 November 2026; the library catalog's "at least 14 days old" rule is not carried here, Planning's G1). Each archive
// was downloaded from its github.com release address, and every entry read and hashed. No build type was run on a real
// graphics card by the people who pinned it: `ranOn` stays empty, and the Download window says "not run by us" (G15),
// until a run is recorded in RELEASING.md and here.

/** The address every archive is fetched from, and the one host its redirect may go to. */
export const ENGINE_FETCH_HOST = "github.com";
export const ENGINE_ASSET_HOST = "release-assets.githubusercontent.com";
/** llama.cpp's own release page, the only one PROMPIT fetches from. */
export const LLAMA_RELEASES = "https://github.com/ggml-org/llama.cpp/releases/download/";

/** The second wall (G6): fixed ceilings no pin may pass, just above the largest real figures of b12611 (the Linux
 *  NVIDIA runtime archive, 594,376,052 bytes packed and 868,893,264 unpacked; its libcublasLt.so.12 is 751,775,824;
 *  the Windows CUDA build's ggml-cuda.dll is 767,581,696; 63 entries in a Linux archive, 33 files kept from one). The
 *  per-archive limits come from the pins themselves; these hold even if a pin were wrong. A test holds every entry under
 *  them. */
export const ENGINE_MAX_ARCHIVE_BYTES = 640 * 1024 * 1024;
export const ENGINE_MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
export const ENGINE_MAX_FILE_BYTES = 800 * 1024 * 1024;
export const ENGINE_MAX_ENTRIES = 128;
export const ENGINE_MAX_FILES = 64;
/** An archive entry's name, here and in the unpacking child: printable ASCII, at most this long. */
export const ENGINE_MAX_NAME = 100;

export type EngineOs = "windows" | "linux";
/** NVIDIA (CUDA), general graphics (Vulkan: AMD, Intel and NVIDIA cards), no graphics card. */
export type EngineBuildType = "nvidia" | "vulkan" | "cpu";
export const ENGINE_BUILD_TYPES: readonly EngineBuildType[] = ["nvidia", "vulkan", "cpu"];
/** The words the operator reads for each type. */
export const ENGINE_TYPE_WORDS: Record<EngineBuildType, string> = {
  nvidia: "NVIDIA", vulkan: "general graphics (AMD, Intel, NVIDIA)", cpu: "no graphics card",
};

export interface EngineFile { member: string; name: string; size: number; sha256: string }
export interface EngineLink { member: string; name: string; target: string }
export interface EngineArchive {
  file: string; format: "zip" | "tgz"; size: number; sha256: string;
  /** Every entry in the archive, folders and links included, and the bytes of all its files, kept or not. */
  entries: number; allBytes: number;
  files: EngineFile[]; links: EngineLink[];
}
export interface EngineBuild {
  id: string; tag: string; os: EngineOs; type: EngineBuildType;
  archives: EngineArchive[];
  /** Where this type was actually run by whoever pinned it (G15). Empty: "not run by us". */
  ranOn?: string;
}

/** The words of the notice shown before an NVIDIA build is downloaded (operator's pick G10, 25 November 2026 22:42Z).
 *  One constant: the page shows exactly this. */
export const NVIDIA_LICENCE_NOTICE = "The NVIDIA build includes NVIDIA's CUDA runtime files, which come under NVIDIA's own licence terms, not llama.cpp's.";

export const ENGINE_CATALOG: readonly EngineBuild[] = [
  {
    id: "llama.cpp-b12611-linux-cpu", tag: "b12611", os: "linux", type: "cpu",
    archives: [
      {
        file: "llama-b12611-bin-ubuntu-x64.tar.gz", format: "tgz", size: 23184875, sha256: "d2a270c7043ddfbc4f243aab0fcb34b8f647b2eb71ac80813b43d4e367db7035",
        entries: 62, allBytes: 59455046,
        files: [
          { member: "llama-b12611/LICENSE", name: "LICENSE", size: 1078, sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d" },
          { member: "llama-b12611/libggml-base.so.1.0.0", name: "libggml-base.so.1.0.0", size: 937600, sha256: "a34b3dde8d03ef1fe5d9e195b9b397199996afdea76e2ec2eee71fc25b902b13" },
          { member: "llama-b12611/libggml-cpu-alderlake.so", name: "libggml-cpu-alderlake.so", size: 1476888, sha256: "39a13d7912b4cbb9729b9a2486182c9ba84729ffff99ed5cfbe608906aab7a17" },
          { member: "llama-b12611/libggml-cpu-cannonlake.so", name: "libggml-cpu-cannonlake.so", size: 1635832, sha256: "082fe44050fe6e918bf60953c3cd461b580bc183bb41a6d236ad04724e2f98d5" },
          { member: "llama-b12611/libggml-cpu-cascadelake.so", name: "libggml-cpu-cascadelake.so", size: 1651920, sha256: "a192c291e201e48630e6372b018bc9ddd0e14e71b0d740e926571720a191f3a6" },
          { member: "llama-b12611/libggml-cpu-cooperlake.so", name: "libggml-cpu-cooperlake.so", size: 1647896, sha256: "758693b26d5636f5cac4658759280ee474a905820dba1943d555afc652d3e700" },
          { member: "llama-b12611/libggml-cpu-haswell.so", name: "libggml-cpu-haswell.so", size: 1476888, sha256: "ef1ccb250070d6456a911d73a246e8b9c4761bd7f976f4935faa900caa13c03d" },
          { member: "llama-b12611/libggml-cpu-icelake.so", name: "libggml-cpu-icelake.so", size: 1651920, sha256: "a3cb9a648909a4c65bf1b852e843680e12fe5b97a9a5782d2629f820cc2c6977" },
          { member: "llama-b12611/libggml-cpu-ivybridge.so", name: "libggml-cpu-ivybridge.so", size: 1416624, sha256: "9468363ccabcdf57fb5b1dbfbfc143e6116736526057fe8a0d505ce6a70dcaf1" },
          { member: "llama-b12611/libggml-cpu-piledriver.so", name: "libggml-cpu-piledriver.so", size: 1408432, sha256: "21e56549477b782072808e7b4857a09ad1991697a5ca03db9af53faa987d5fd6" },
          { member: "llama-b12611/libggml-cpu-sandybridge.so", name: "libggml-cpu-sandybridge.so", size: 1381784, sha256: "9d6cc7e9a7c5a34fbd754abe9b37b5fed6c04304699d0ce99df32d08034c4dc0" },
          { member: "llama-b12611/libggml-cpu-sapphirerapids.so", name: "libggml-cpu-sapphirerapids.so", size: 1918320, sha256: "6cf5ef0a0485334ee62eadc1f2961747b7a3042bc99eb37a2002bfece2d05a75" },
          { member: "llama-b12611/libggml-cpu-skylakex.so", name: "libggml-cpu-skylakex.so", size: 1635832, sha256: "9c73a9bdbec288bc187a992cbf02be4efdf2a00766ba32c1ea57623950d4b974" },
          { member: "llama-b12611/libggml-cpu-sse42.so", name: "libggml-cpu-sse42.so", size: 993520, sha256: "ac5caea1c9dfc2cb0cc12b99ed2bf82ca0856b1bca00103e80e6bc04c740a866" },
          { member: "llama-b12611/libggml-cpu-x64.so", name: "libggml-cpu-x64.so", size: 993520, sha256: "e84534f6834ac8e75dc5e6a86f62e01235cece25f556316ebdc62c8a0ba8ca61" },
          { member: "llama-b12611/libggml-cpu-zen4.so", name: "libggml-cpu-zen4.so", size: 1647896, sha256: "39698ac74cd0fa14473ee496a8a91a60a8e5c9cefd47866fab68b886fc38dd02" },
          { member: "llama-b12611/libggml-rpc.so", name: "libggml-rpc.so", size: 328712, sha256: "4d62f439e87d372951c5a06999cbaafa935d5132abfc80720508e450a355ae69" },
          { member: "llama-b12611/libggml.so.1.0.0", name: "libggml.so.1.0.0", size: 51040, sha256: "405441c70127eb7fbf000ee9681a8ef9e4a540f151bed57d1475b8115b6b46d4" },
          { member: "llama-b12611/libllama-batched-bench-impl.so", name: "libllama-batched-bench-impl.so", size: 48904, sha256: "e6e97404170a5015d221ab72108e2d7541297968d7030cf7594c2354eac9465e" },
          { member: "llama-b12611/libllama-bench-impl.so", name: "libllama-bench-impl.so", size: 491000, sha256: "79947bbebe8bf5dbae6c0eaf1dec4c11eb95dcb824781ef47e4ff1b69089823c" },
          { member: "llama-b12611/libllama-cli-impl.so", name: "libllama-cli-impl.so", size: 285856, sha256: "8c019618eadb6e49a048a6128c20ad72b7d3eaf1f3f2fc03da497f575345545b" },
          { member: "llama-b12611/libllama-common.so.1.0.0", name: "libllama-common.so.1.0.0", size: 7037384, sha256: "dd50b38979f7385a75de6f2bd33eabb8c75ea2ef51e57d7b3e03ac5fd34780ff" },
          { member: "llama-b12611/libllama-completion-impl.so", name: "libllama-completion-impl.so", size: 144976, sha256: "d673cbe5b9d11ebe9573c971cdb32db86627ba9b354d1079d7721633dc3ded6a" },
          { member: "llama-b12611/libllama-fit-params-impl.so", name: "libllama-fit-params-impl.so", size: 44304, sha256: "30eda646e3eee15ed43743f4be0dbe96bafe02c398922b18adb2ac4aaef90411" },
          { member: "llama-b12611/libllama-perplexity-impl.so", name: "libllama-perplexity-impl.so", size: 171912, sha256: "0c9393fde469fdc7cb462d856c68dd82465e496fddb0444761b6041b7ab70c92" },
          { member: "llama-b12611/libllama-quantize-impl.so", name: "libllama-quantize-impl.so", size: 86384, sha256: "5a37c340dce5f79fe7040f78cee216d169e902ef7ac39c34fbee9c20feefde7c" },
          { member: "llama-b12611/libllama-server-impl.so", name: "libllama-server-impl.so", size: 7945480, sha256: "3c779013a2d2c4a7831463b4245b38cd8552e09f96ddc439c2290a212eaef514" },
          { member: "llama-b12611/libllama.so.1.0.0", name: "libllama.so.1.0.0", size: 5629360, sha256: "c8577e99f150a336f60358adfad7f5a07f1afa69d2f901c37801088928260723" },
          { member: "llama-b12611/libmtmd.so.1.0.0", name: "libmtmd.so.1.0.0", size: 3006832, sha256: "4d64e0bd6e404ae4457a22b0ba0d6cb3aa209e96e0c43b7264c34b829e4e248d" },
          { member: "llama-b12611/llama-fit-params", name: "llama-fit-params", size: 15968, sha256: "b2ad073a0c093706e5dfdfe2c9864d199ed921e49ea0383a7d0013e2ad8a81c8" },
          { member: "llama-b12611/llama-server", name: "llama-server", size: 30840, sha256: "875f00fc8cefafde7c56846be31f8a8abb370590a843f501660b63677c8cbe6a" },
        ],
        links: [
          { member: "llama-b12611/libggml-base.so", name: "libggml-base.so", target: "libggml-base.so.1" },
          { member: "llama-b12611/libggml-base.so.1", name: "libggml-base.so.1", target: "libggml-base.so.1.0.0" },
          { member: "llama-b12611/libggml.so", name: "libggml.so", target: "libggml.so.1" },
          { member: "llama-b12611/libggml.so.1", name: "libggml.so.1", target: "libggml.so.1.0.0" },
          { member: "llama-b12611/libllama-common.so", name: "libllama-common.so", target: "libllama-common.so.1" },
          { member: "llama-b12611/libllama-common.so.1", name: "libllama-common.so.1", target: "libllama-common.so.1.0.0" },
          { member: "llama-b12611/libllama.so", name: "libllama.so", target: "libllama.so.1" },
          { member: "llama-b12611/libllama.so.1", name: "libllama.so.1", target: "libllama.so.1.0.0" },
          { member: "llama-b12611/libmtmd.so", name: "libmtmd.so", target: "libmtmd.so.1" },
          { member: "llama-b12611/libmtmd.so.1", name: "libmtmd.so.1", target: "libmtmd.so.1.0.0" },
        ],
      },
    ],
  },
  {
    id: "llama.cpp-b12611-linux-vulkan", tag: "b12611", os: "linux", type: "vulkan",
    archives: [
      {
        file: "llama-b12611-bin-ubuntu-vulkan-x64.tar.gz", format: "tgz", size: 36864051, sha256: "f7253b99c1e3cdaa11c65dfe25a8a2595a7f8e427120dd68a7166af0d06ff321",
        entries: 63, allBytes: 103440262,
        files: [
          { member: "llama-b12611/LICENSE", name: "LICENSE", size: 1078, sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d" },
          { member: "llama-b12611/libggml-base.so.1.0.0", name: "libggml-base.so.1.0.0", size: 937600, sha256: "a34b3dde8d03ef1fe5d9e195b9b397199996afdea76e2ec2eee71fc25b902b13" },
          { member: "llama-b12611/libggml-cpu-alderlake.so", name: "libggml-cpu-alderlake.so", size: 1476888, sha256: "39a13d7912b4cbb9729b9a2486182c9ba84729ffff99ed5cfbe608906aab7a17" },
          { member: "llama-b12611/libggml-cpu-cannonlake.so", name: "libggml-cpu-cannonlake.so", size: 1635832, sha256: "082fe44050fe6e918bf60953c3cd461b580bc183bb41a6d236ad04724e2f98d5" },
          { member: "llama-b12611/libggml-cpu-cascadelake.so", name: "libggml-cpu-cascadelake.so", size: 1651920, sha256: "a192c291e201e48630e6372b018bc9ddd0e14e71b0d740e926571720a191f3a6" },
          { member: "llama-b12611/libggml-cpu-cooperlake.so", name: "libggml-cpu-cooperlake.so", size: 1647896, sha256: "758693b26d5636f5cac4658759280ee474a905820dba1943d555afc652d3e700" },
          { member: "llama-b12611/libggml-cpu-haswell.so", name: "libggml-cpu-haswell.so", size: 1476888, sha256: "ef1ccb250070d6456a911d73a246e8b9c4761bd7f976f4935faa900caa13c03d" },
          { member: "llama-b12611/libggml-cpu-icelake.so", name: "libggml-cpu-icelake.so", size: 1651920, sha256: "a3cb9a648909a4c65bf1b852e843680e12fe5b97a9a5782d2629f820cc2c6977" },
          { member: "llama-b12611/libggml-cpu-ivybridge.so", name: "libggml-cpu-ivybridge.so", size: 1416624, sha256: "9468363ccabcdf57fb5b1dbfbfc143e6116736526057fe8a0d505ce6a70dcaf1" },
          { member: "llama-b12611/libggml-cpu-piledriver.so", name: "libggml-cpu-piledriver.so", size: 1408432, sha256: "21e56549477b782072808e7b4857a09ad1991697a5ca03db9af53faa987d5fd6" },
          { member: "llama-b12611/libggml-cpu-sandybridge.so", name: "libggml-cpu-sandybridge.so", size: 1381784, sha256: "9d6cc7e9a7c5a34fbd754abe9b37b5fed6c04304699d0ce99df32d08034c4dc0" },
          { member: "llama-b12611/libggml-cpu-sapphirerapids.so", name: "libggml-cpu-sapphirerapids.so", size: 1918320, sha256: "6cf5ef0a0485334ee62eadc1f2961747b7a3042bc99eb37a2002bfece2d05a75" },
          { member: "llama-b12611/libggml-cpu-skylakex.so", name: "libggml-cpu-skylakex.so", size: 1635832, sha256: "9c73a9bdbec288bc187a992cbf02be4efdf2a00766ba32c1ea57623950d4b974" },
          { member: "llama-b12611/libggml-cpu-sse42.so", name: "libggml-cpu-sse42.so", size: 993520, sha256: "ac5caea1c9dfc2cb0cc12b99ed2bf82ca0856b1bca00103e80e6bc04c740a866" },
          { member: "llama-b12611/libggml-cpu-x64.so", name: "libggml-cpu-x64.so", size: 993520, sha256: "e84534f6834ac8e75dc5e6a86f62e01235cece25f556316ebdc62c8a0ba8ca61" },
          { member: "llama-b12611/libggml-cpu-zen4.so", name: "libggml-cpu-zen4.so", size: 1647896, sha256: "39698ac74cd0fa14473ee496a8a91a60a8e5c9cefd47866fab68b886fc38dd02" },
          { member: "llama-b12611/libggml-rpc.so", name: "libggml-rpc.so", size: 328712, sha256: "4d62f439e87d372951c5a06999cbaafa935d5132abfc80720508e450a355ae69" },
          { member: "llama-b12611/libggml-vulkan.so", name: "libggml-vulkan.so", size: 43985216, sha256: "2c466574b22969429ba62a029dcd4ebe5caa2a8d3d5858ea9dcb40fb316cd522" },
          { member: "llama-b12611/libggml.so.1.0.0", name: "libggml.so.1.0.0", size: 51040, sha256: "405441c70127eb7fbf000ee9681a8ef9e4a540f151bed57d1475b8115b6b46d4" },
          { member: "llama-b12611/libllama-batched-bench-impl.so", name: "libllama-batched-bench-impl.so", size: 48904, sha256: "e6e97404170a5015d221ab72108e2d7541297968d7030cf7594c2354eac9465e" },
          { member: "llama-b12611/libllama-bench-impl.so", name: "libllama-bench-impl.so", size: 491000, sha256: "79947bbebe8bf5dbae6c0eaf1dec4c11eb95dcb824781ef47e4ff1b69089823c" },
          { member: "llama-b12611/libllama-cli-impl.so", name: "libllama-cli-impl.so", size: 285856, sha256: "8c019618eadb6e49a048a6128c20ad72b7d3eaf1f3f2fc03da497f575345545b" },
          { member: "llama-b12611/libllama-common.so.1.0.0", name: "libllama-common.so.1.0.0", size: 7037384, sha256: "dd50b38979f7385a75de6f2bd33eabb8c75ea2ef51e57d7b3e03ac5fd34780ff" },
          { member: "llama-b12611/libllama-completion-impl.so", name: "libllama-completion-impl.so", size: 144976, sha256: "d673cbe5b9d11ebe9573c971cdb32db86627ba9b354d1079d7721633dc3ded6a" },
          { member: "llama-b12611/libllama-fit-params-impl.so", name: "libllama-fit-params-impl.so", size: 44304, sha256: "30eda646e3eee15ed43743f4be0dbe96bafe02c398922b18adb2ac4aaef90411" },
          { member: "llama-b12611/libllama-perplexity-impl.so", name: "libllama-perplexity-impl.so", size: 171912, sha256: "0c9393fde469fdc7cb462d856c68dd82465e496fddb0444761b6041b7ab70c92" },
          { member: "llama-b12611/libllama-quantize-impl.so", name: "libllama-quantize-impl.so", size: 86384, sha256: "5a37c340dce5f79fe7040f78cee216d169e902ef7ac39c34fbee9c20feefde7c" },
          { member: "llama-b12611/libllama-server-impl.so", name: "libllama-server-impl.so", size: 7945480, sha256: "3c779013a2d2c4a7831463b4245b38cd8552e09f96ddc439c2290a212eaef514" },
          { member: "llama-b12611/libllama.so.1.0.0", name: "libllama.so.1.0.0", size: 5629360, sha256: "c8577e99f150a336f60358adfad7f5a07f1afa69d2f901c37801088928260723" },
          { member: "llama-b12611/libmtmd.so.1.0.0", name: "libmtmd.so.1.0.0", size: 3006832, sha256: "4d64e0bd6e404ae4457a22b0ba0d6cb3aa209e96e0c43b7264c34b829e4e248d" },
          { member: "llama-b12611/llama-fit-params", name: "llama-fit-params", size: 15968, sha256: "b2ad073a0c093706e5dfdfe2c9864d199ed921e49ea0383a7d0013e2ad8a81c8" },
          { member: "llama-b12611/llama-server", name: "llama-server", size: 30840, sha256: "875f00fc8cefafde7c56846be31f8a8abb370590a843f501660b63677c8cbe6a" },
        ],
        links: [
          { member: "llama-b12611/libggml-base.so", name: "libggml-base.so", target: "libggml-base.so.1" },
          { member: "llama-b12611/libggml-base.so.1", name: "libggml-base.so.1", target: "libggml-base.so.1.0.0" },
          { member: "llama-b12611/libggml.so", name: "libggml.so", target: "libggml.so.1" },
          { member: "llama-b12611/libggml.so.1", name: "libggml.so.1", target: "libggml.so.1.0.0" },
          { member: "llama-b12611/libllama-common.so", name: "libllama-common.so", target: "libllama-common.so.1" },
          { member: "llama-b12611/libllama-common.so.1", name: "libllama-common.so.1", target: "libllama-common.so.1.0.0" },
          { member: "llama-b12611/libllama.so", name: "libllama.so", target: "libllama.so.1" },
          { member: "llama-b12611/libllama.so.1", name: "libllama.so.1", target: "libllama.so.1.0.0" },
          { member: "llama-b12611/libmtmd.so", name: "libmtmd.so", target: "libmtmd.so.1" },
          { member: "llama-b12611/libmtmd.so.1", name: "libmtmd.so.1", target: "libmtmd.so.1.0.0" },
        ],
      },
    ],
  },
  {
    id: "llama.cpp-b12611-linux-nvidia", tag: "b12611", os: "linux", type: "nvidia",
    archives: [
      {
        file: "llama-b12611-bin-ubuntu-cuda-12.8-x64.tar.gz", format: "tgz", size: 220056239, sha256: "7f45fec1288a3332d78c48f77ef1a8a08008e0681ff95eae2285432b90dc956d",
        entries: 63, allBytes: 281668422,
        files: [
          { member: "llama-b12611/LICENSE", name: "LICENSE", size: 1078, sha256: "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d" },
          { member: "llama-b12611/libggml-base.so.1.0.0", name: "libggml-base.so.1.0.0", size: 970272, sha256: "630eb33e8191b0bf3f7d0769804184c7f7047f9bb69895df68e7faaae729a310" },
          { member: "llama-b12611/libggml-cpu-alderlake.so", name: "libggml-cpu-alderlake.so", size: 1462976, sha256: "cdc63a4522c9f54de8690d6ae7d0537da4017c33a25ce5c001bb2a28d8667cd2" },
          { member: "llama-b12611/libggml-cpu-cannonlake.so", name: "libggml-cpu-cannonlake.so", size: 1654672, sha256: "cee3c37cd66c93d66027c0902d4570f229985255e439a860280bdcc47b1ac87d" },
          { member: "llama-b12611/libggml-cpu-cascadelake.so", name: "libggml-cpu-cascadelake.so", size: 1666664, sha256: "3ca56e6070b88d0b58b6ab008a966256da3c5f550f1119de8942554d9cbded5e" },
          { member: "llama-b12611/libggml-cpu-cooperlake.so", name: "libggml-cpu-cooperlake.so", size: 1666832, sha256: "8c2832557f78cf8ca92af5998b54269f2f34011f247d55f58f111e0b01efd05c" },
          { member: "llama-b12611/libggml-cpu-haswell.so", name: "libggml-cpu-haswell.so", size: 1467072, sha256: "d42667ff9ebddc825f010379499c2beda42c018ed9d04e2bb9a3471a73a6a09f" },
          { member: "llama-b12611/libggml-cpu-icelake.so", name: "libggml-cpu-icelake.so", size: 1666664, sha256: "18c4e43b62fffc4cc3a1a2a031afde301b424c82382fc0f048141408482a5510" },
          { member: "llama-b12611/libggml-cpu-ivybridge.so", name: "libggml-cpu-ivybridge.so", size: 1386352, sha256: "ec67dc030060d56f3ebf149a0e98cffc187ac9eaf801135d61f8493c192877d0" },
          { member: "llama-b12611/libggml-cpu-piledriver.so", name: "libggml-cpu-piledriver.so", size: 1386352, sha256: "abba4b39d4e390e2b9e91da59572f04af0f2907a841181438821f2596e45c769" },
          { member: "llama-b12611/libggml-cpu-sandybridge.so", name: "libggml-cpu-sandybridge.so", size: 1367888, sha256: "e2d5f8ab4a5ace45f7f0703e73c9dd5ce61863978a37657d611dcd7eb8a48f18" },
          { member: "llama-b12611/libggml-cpu-sapphirerapids.so", name: "libggml-cpu-sapphirerapids.so", size: 1908552, sha256: "db637761fc19593d5f636cb912780f353f09d54458bcb914c14d8821c8e26a9e" },
          { member: "llama-b12611/libggml-cpu-skylakex.so", name: "libggml-cpu-skylakex.so", size: 1654672, sha256: "56e9b04164027331821181f563e5d209f013a7b3f10a34fb08b83c12eb06fb38" },
          { member: "llama-b12611/libggml-cpu-sse42.so", name: "libggml-cpu-sse42.so", size: 1041072, sha256: "499caa2c402057b31ca1102dbbde3fe8b7744346faba6dced984c10117e9f074" },
          { member: "llama-b12611/libggml-cpu-x64.so", name: "libggml-cpu-x64.so", size: 1041032, sha256: "2c95e6a61131c0edf370d1c72526615d1f5d9fd742a5d23e876671f6548bcb36" },
          { member: "llama-b12611/libggml-cpu-zen4.so", name: "libggml-cpu-zen4.so", size: 1666832, sha256: "4a5870019e5923ba225cdd4b1287042d02bd8d55145cfbe568a3ab1eaa91bf34" },
          { member: "llama-b12611/libggml-cuda.so", name: "libggml-cuda.so", size: 222390608, sha256: "61321f760aa550106dba0283bc1471536ad1a6393525b9d9d30ad0a901c09301" },
          { member: "llama-b12611/libggml-rpc.so", name: "libggml-rpc.so", size: 328096, sha256: "1f291405edbd170e88e058521ccb2487ac99528198559512f1b3625303bc0781" },
          { member: "llama-b12611/libggml.so.1.0.0", name: "libggml.so.1.0.0", size: 55960, sha256: "543a065a12a6bfa7a99e0d98ea35fe68c7944c404e1f3d1849292e7b29812db7" },
          { member: "llama-b12611/libllama-batched-bench-impl.so", name: "libllama-batched-bench-impl.so", size: 44656, sha256: "97b0a82b2446fcd79b98ccb9aee20d516d1a3d1e902412f746d2c89600dce9b6" },
          { member: "llama-b12611/libllama-bench-impl.so", name: "libllama-bench-impl.so", size: 490056, sha256: "e0b28764fea076c9ac95c352f112dd418df92f7cc50186f2711f1e6d19007802" },
          { member: "llama-b12611/libllama-cli-impl.so", name: "libllama-cli-impl.so", size: 268744, sha256: "4837b21b843ec47eb633fb1a796adaea26d55aeddb25c7f45af9060af4d18459" },
          { member: "llama-b12611/libllama-common.so.1.0.0", name: "libllama-common.so.1.0.0", size: 6922664, sha256: "93347193881163984b13a5e7cef6cf4bcbb35e3828fb728c3d9d43c227b03e3f" },
          { member: "llama-b12611/libllama-completion-impl.so", name: "libllama-completion-impl.so", size: 137912, sha256: "52a8c0ae67d5ebfe1def7e6acd45d30dfc448fe0d32f1a5029fa0b81ab13e6f7" },
          { member: "llama-b12611/libllama-fit-params-impl.so", name: "libllama-fit-params-impl.so", size: 44344, sha256: "7287ec8e2e63c11df4620f94b03748a196fc1f1ed48ec445521932632206e9a7" },
          { member: "llama-b12611/libllama-perplexity-impl.so", name: "libllama-perplexity-impl.so", size: 164776, sha256: "2e970cff073bd3c4292c34c0556b7f39b0b2cfbf587d0003bcfb384367c3e6f3" },
          { member: "llama-b12611/libllama-quantize-impl.so", name: "libllama-quantize-impl.so", size: 94344, sha256: "e165409b432cacd4c61c4e2c1031a220b5f0207a2710731c5a15a6061901cc38" },
          { member: "llama-b12611/libllama-server-impl.so", name: "libllama-server-impl.so", size: 7717328, sha256: "d2609e768cd1bcca4f10b916aacbe2092702c55d00f81a27959e165b8e7f2e85" },
          { member: "llama-b12611/libllama.so.1.0.0", name: "libllama.so.1.0.0", size: 5755888, sha256: "4aeb823f3cb362c92faab37a1ab771c64f1e8dfa45669d9ac2e1124944264bdb" },
          { member: "llama-b12611/libmtmd.so.1.0.0", name: "libmtmd.so.1.0.0", size: 2969168, sha256: "6224d8f7a8133b492f729cb42f78f5ce6dc66fc878b24722af6c862c201f2f3f" },
          { member: "llama-b12611/llama-fit-params", name: "llama-fit-params", size: 15968, sha256: "140a1326c0556d44fb96fad5fed3d1910e28525911c57676f5ff0fd11923265e" },
          { member: "llama-b12611/llama-server", name: "llama-server", size: 30872, sha256: "e6f862edd2cc0142f5d4cacde050ffd8835e5beeecd4c7fe8e9839b6b217017b" },
        ],
        links: [
          { member: "llama-b12611/libggml-base.so", name: "libggml-base.so", target: "libggml-base.so.1" },
          { member: "llama-b12611/libggml-base.so.1", name: "libggml-base.so.1", target: "libggml-base.so.1.0.0" },
          { member: "llama-b12611/libggml.so", name: "libggml.so", target: "libggml.so.1" },
          { member: "llama-b12611/libggml.so.1", name: "libggml.so.1", target: "libggml.so.1.0.0" },
          { member: "llama-b12611/libllama-common.so", name: "libllama-common.so", target: "libllama-common.so.1" },
          { member: "llama-b12611/libllama-common.so.1", name: "libllama-common.so.1", target: "libllama-common.so.1.0.0" },
          { member: "llama-b12611/libllama.so", name: "libllama.so", target: "libllama.so.1" },
          { member: "llama-b12611/libllama.so.1", name: "libllama.so.1", target: "libllama.so.1.0.0" },
          { member: "llama-b12611/libmtmd.so", name: "libmtmd.so", target: "libmtmd.so.1" },
          { member: "llama-b12611/libmtmd.so.1", name: "libmtmd.so.1", target: "libmtmd.so.1.0.0" },
        ],
      },
      {
        file: "cudart-llama-b12611-bin-ubuntu-cuda-12.8-x64.tar.gz", format: "tgz", size: 594376052, sha256: "7ae69505d858f5b2a17d5177905620456c048c4ecb440530de1146532b8e7afd",
        entries: 4, allBytes: 868893264,
        files: [
          { member: "cudart-llama-b12611-bin-ubuntu-cuda-12.8-x64/libcublas.so.12", name: "libcublas.so.12", size: 116388640, sha256: "18a5df540d156e9aff0363776fefab7884b614f122847b51c3eb1da772048e5c" },
          { member: "cudart-llama-b12611-bin-ubuntu-cuda-12.8-x64/libcublasLt.so.12", name: "libcublasLt.so.12", size: 751775824, sha256: "974927b9af78cadc0412ea3ab296da791af02c2dd0de5a35b5f0fbb8dc5d0a4d" },
          { member: "cudart-llama-b12611-bin-ubuntu-cuda-12.8-x64/libcudart.so.12", name: "libcudart.so.12", size: 728800, sha256: "c3a75b33af334a3486d197dbd1584a2985183ba4688d237a2be5f2f679329920" },
        ],
        links: [
        ],
      },
    ],
  },
  {
    id: "llama.cpp-b12611-windows-cpu", tag: "b12611", os: "windows", type: "cpu",
    archives: [
      {
        file: "llama-b12611-bin-win-cpu-x64.zip", format: "zip", size: 25009112, sha256: "e9e06ce5b9c78c02a6c639e601c7f6bb05c01a4be7cf1899abfe63bebb1c2c59",
        entries: 52, allBytes: 65676573,
        files: [
          { member: "LICENSE-LLVM-OpenMP", name: "LICENSE-LLVM-OpenMP", size: 19741, sha256: "fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4" },
          { member: "ggml-base.dll", name: "ggml-base.dll", size: 840704, sha256: "23e78f5f1afef3aa364886653db5db802518e303c34268a3d2d843057299c002" },
          { member: "ggml-cpu-alderlake.dll", name: "ggml-cpu-alderlake.dll", size: 1496576, sha256: "7a8d247a1e58c18559829234a9fffd83e99b5d8ada9bdd793388eca720914c97" },
          { member: "ggml-cpu-cannonlake.dll", name: "ggml-cpu-cannonlake.dll", size: 1731584, sha256: "eaf1c714d1a343f9c6995752637a14d1fbe95c55f516bb428fddde408b2e214b" },
          { member: "ggml-cpu-cascadelake.dll", name: "ggml-cpu-cascadelake.dll", size: 1700352, sha256: "6da1e41a15917c14f03a6463cc35d189f02cc02e2323e6053e311000a98687f0" },
          { member: "ggml-cpu-cooperlake.dll", name: "ggml-cpu-cooperlake.dll", size: 1709568, sha256: "427f6a9e9b2af1eeefc6693fba55cd7dd72b0d7e4bbb21e3438fa103cd79f3bf" },
          { member: "ggml-cpu-haswell.dll", name: "ggml-cpu-haswell.dll", size: 1503232, sha256: "50d0e2381766cf3b760b0b08824832d499d1d2777f11003ef4ccd0235e4f6b1f" },
          { member: "ggml-cpu-icelake.dll", name: "ggml-cpu-icelake.dll", size: 1709056, sha256: "1198930875e60022a2c635a2195a41a185e7db15f3e2d65e4ac082d62d58d127" },
          { member: "ggml-cpu-ivybridge.dll", name: "ggml-cpu-ivybridge.dll", size: 1370624, sha256: "4df76f0d091d1853db5252fc96e5f583036ef4e9b211fd8332a6a1e5065be854" },
          { member: "ggml-cpu-piledriver.dll", name: "ggml-cpu-piledriver.dll", size: 1365504, sha256: "92429aea4d54645f6db42a8b8d600c48f0e0f5c59e7604c9b89592c6053e9b46" },
          { member: "ggml-cpu-sandybridge.dll", name: "ggml-cpu-sandybridge.dll", size: 1340416, sha256: "7d35ffa1756e5f85dd40f21869ad6a35c156ceaf621808dc7afa913dc837a78d" },
          { member: "ggml-cpu-sapphirerapids.dll", name: "ggml-cpu-sapphirerapids.dll", size: 1988608, sha256: "bf54ef4e30957ae6086ec2d50b71ff12b4b61d706b7724f135523fe751a9dbbc" },
          { member: "ggml-cpu-skylakex.dll", name: "ggml-cpu-skylakex.dll", size: 1722880, sha256: "c158dd1883d7c1e36b3b958c5cf213df22107d77087f5d296519761417832d8b" },
          { member: "ggml-cpu-sse42.dll", name: "ggml-cpu-sse42.dll", size: 963584, sha256: "35341927f30afdfc1ac6a50355b2010e0962a6a9ca11b3f8bc3b09c4c64ed666" },
          { member: "ggml-cpu-x64.dll", name: "ggml-cpu-x64.dll", size: 956928, sha256: "15a527be529366bdc904861d2fd3acf1091e5456eb9af0484e5e0c1490372ca1" },
          { member: "ggml-cpu-zen4.dll", name: "ggml-cpu-zen4.dll", size: 1718272, sha256: "2d302891d18eb8ae828a0ebf035f581156fa4cad235a4d26b94e971b26bd58d7" },
          { member: "ggml-rpc.dll", name: "ggml-rpc.dll", size: 234496, sha256: "66bc5f47dad3cf5bf73866822ba539b21db5e356d39c9b1fa0b5433a2c57924c" },
          { member: "ggml.dll", name: "ggml.dll", size: 78848, sha256: "9c54f1a33ad013b579b9e9f41afcfede2a0d48c98e412f5039f4ea5fcd46594a" },
          { member: "libomp.dll", name: "libomp.dll", size: 856064, sha256: "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40" },
          { member: "llama-batched-bench-impl.dll", name: "llama-batched-bench-impl.dll", size: 62464, sha256: "40b66ab93ca61b824c1d984ae5f2da00705a105e83bc93aff9542b207de9e624" },
          { member: "llama-bench-impl.dll", name: "llama-bench-impl.dll", size: 408576, sha256: "2bed29ac8665d11b368761e6162ad11d9ff12fff303c75109ccc213d41bc8247" },
          { member: "llama-cli-impl.dll", name: "llama-cli-impl.dll", size: 3417088, sha256: "111ccb2ddd30340c71c930b3e0ee3987bd75a20c94bc91349638fb630d1e0569" },
          { member: "llama-common.dll", name: "llama-common.dll", size: 8622592, sha256: "c556582ec5951a5e2d4fa0fae1b166456e5c15a440f20fed6f4375abde2505a1" },
          { member: "llama-completion-impl.dll", name: "llama-completion-impl.dll", size: 140800, sha256: "02ed55af28e50a25700c33fcfb0bb4e43ca86d3fde93a6be8b971587809f09ff" },
          { member: "llama-fit-params-impl.dll", name: "llama-fit-params-impl.dll", size: 48128, sha256: "883dd5a23a7f87eebdfb7e0b55c02751274348862452b3bc2af4950caf1d8513" },
          { member: "llama-fit-params.exe", name: "llama-fit-params.exe", size: 10240, sha256: "814a3242ae2818b268c8373e8a3372f5ead1c7c29844d057e6b5d17ab59cf75f" },
          { member: "llama-perplexity-impl.dll", name: "llama-perplexity-impl.dll", size: 198656, sha256: "cb5c3edf7ffb4c99296108f87af671af4222d72ed628c9f191760e79850aca3c" },
          { member: "llama-quantize-impl.dll", name: "llama-quantize-impl.dll", size: 141312, sha256: "b27ef45ad37ee7f5de3265e5f1737e570a343265e393441ff5ba4f9adcac2439" },
          { member: "llama-server-impl.dll", name: "llama-server-impl.dll", size: 9830400, sha256: "7fa2d152a5e4af682d9c5b6d8638f348be097cd705590f8a4b17b715930ac33c" },
          { member: "llama-server.exe", name: "llama-server.exe", size: 10240, sha256: "e09daf6c409adb5d682c03eed0f215dec988c92a39f4fce130c8fa589e4d74c2" },
          { member: "llama.dll", name: "llama.dll", size: 3975680, sha256: "9443d0e13a50fd284ab1d12914488f879a64c1994fa5ef589e32dbb0c820dfb1" },
          { member: "mtmd.dll", name: "mtmd.dll", size: 3000320, sha256: "8772c41fe16a33012ab2f61e5e866f7a63e66c3138a2506bb264b7994e316681" },
        ],
        links: [
        ],
      },
    ],
  },
  {
    id: "llama.cpp-b12611-windows-vulkan", tag: "b12611", os: "windows", type: "vulkan",
    archives: [
      {
        file: "llama-b12611-bin-win-vulkan-x64.zip", format: "zip", size: 38854000, sha256: "c0d572815347f089b288cb9ff8be6d3db7c10028b776a8fed483a71e4693c2a9",
        entries: 53, allBytes: 110543133,
        files: [
          { member: "LICENSE-LLVM-OpenMP", name: "LICENSE-LLVM-OpenMP", size: 19741, sha256: "fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4" },
          { member: "ggml-base.dll", name: "ggml-base.dll", size: 840704, sha256: "23e78f5f1afef3aa364886653db5db802518e303c34268a3d2d843057299c002" },
          { member: "ggml-cpu-alderlake.dll", name: "ggml-cpu-alderlake.dll", size: 1496576, sha256: "7a8d247a1e58c18559829234a9fffd83e99b5d8ada9bdd793388eca720914c97" },
          { member: "ggml-cpu-cannonlake.dll", name: "ggml-cpu-cannonlake.dll", size: 1731584, sha256: "eaf1c714d1a343f9c6995752637a14d1fbe95c55f516bb428fddde408b2e214b" },
          { member: "ggml-cpu-cascadelake.dll", name: "ggml-cpu-cascadelake.dll", size: 1700352, sha256: "6da1e41a15917c14f03a6463cc35d189f02cc02e2323e6053e311000a98687f0" },
          { member: "ggml-cpu-cooperlake.dll", name: "ggml-cpu-cooperlake.dll", size: 1709568, sha256: "427f6a9e9b2af1eeefc6693fba55cd7dd72b0d7e4bbb21e3438fa103cd79f3bf" },
          { member: "ggml-cpu-haswell.dll", name: "ggml-cpu-haswell.dll", size: 1503232, sha256: "50d0e2381766cf3b760b0b08824832d499d1d2777f11003ef4ccd0235e4f6b1f" },
          { member: "ggml-cpu-icelake.dll", name: "ggml-cpu-icelake.dll", size: 1709056, sha256: "1198930875e60022a2c635a2195a41a185e7db15f3e2d65e4ac082d62d58d127" },
          { member: "ggml-cpu-ivybridge.dll", name: "ggml-cpu-ivybridge.dll", size: 1370624, sha256: "4df76f0d091d1853db5252fc96e5f583036ef4e9b211fd8332a6a1e5065be854" },
          { member: "ggml-cpu-piledriver.dll", name: "ggml-cpu-piledriver.dll", size: 1365504, sha256: "92429aea4d54645f6db42a8b8d600c48f0e0f5c59e7604c9b89592c6053e9b46" },
          { member: "ggml-cpu-sandybridge.dll", name: "ggml-cpu-sandybridge.dll", size: 1340416, sha256: "7d35ffa1756e5f85dd40f21869ad6a35c156ceaf621808dc7afa913dc837a78d" },
          { member: "ggml-cpu-sapphirerapids.dll", name: "ggml-cpu-sapphirerapids.dll", size: 1988608, sha256: "bf54ef4e30957ae6086ec2d50b71ff12b4b61d706b7724f135523fe751a9dbbc" },
          { member: "ggml-cpu-skylakex.dll", name: "ggml-cpu-skylakex.dll", size: 1722880, sha256: "c158dd1883d7c1e36b3b958c5cf213df22107d77087f5d296519761417832d8b" },
          { member: "ggml-cpu-sse42.dll", name: "ggml-cpu-sse42.dll", size: 963584, sha256: "35341927f30afdfc1ac6a50355b2010e0962a6a9ca11b3f8bc3b09c4c64ed666" },
          { member: "ggml-cpu-x64.dll", name: "ggml-cpu-x64.dll", size: 956928, sha256: "15a527be529366bdc904861d2fd3acf1091e5456eb9af0484e5e0c1490372ca1" },
          { member: "ggml-cpu-zen4.dll", name: "ggml-cpu-zen4.dll", size: 1718272, sha256: "2d302891d18eb8ae828a0ebf035f581156fa4cad235a4d26b94e971b26bd58d7" },
          { member: "ggml-rpc.dll", name: "ggml-rpc.dll", size: 234496, sha256: "66bc5f47dad3cf5bf73866822ba539b21db5e356d39c9b1fa0b5433a2c57924c" },
          { member: "ggml-vulkan.dll", name: "ggml-vulkan.dll", size: 44866560, sha256: "4bfdc7ac49c30aeb12f54c27bb2e5552e976dcec8a1ad16bfda9dbfdaad14458" },
          { member: "ggml.dll", name: "ggml.dll", size: 78848, sha256: "9c54f1a33ad013b579b9e9f41afcfede2a0d48c98e412f5039f4ea5fcd46594a" },
          { member: "libomp.dll", name: "libomp.dll", size: 856064, sha256: "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40" },
          { member: "llama-batched-bench-impl.dll", name: "llama-batched-bench-impl.dll", size: 62464, sha256: "40b66ab93ca61b824c1d984ae5f2da00705a105e83bc93aff9542b207de9e624" },
          { member: "llama-bench-impl.dll", name: "llama-bench-impl.dll", size: 408576, sha256: "2bed29ac8665d11b368761e6162ad11d9ff12fff303c75109ccc213d41bc8247" },
          { member: "llama-cli-impl.dll", name: "llama-cli-impl.dll", size: 3417088, sha256: "111ccb2ddd30340c71c930b3e0ee3987bd75a20c94bc91349638fb630d1e0569" },
          { member: "llama-common.dll", name: "llama-common.dll", size: 8622592, sha256: "c556582ec5951a5e2d4fa0fae1b166456e5c15a440f20fed6f4375abde2505a1" },
          { member: "llama-completion-impl.dll", name: "llama-completion-impl.dll", size: 140800, sha256: "02ed55af28e50a25700c33fcfb0bb4e43ca86d3fde93a6be8b971587809f09ff" },
          { member: "llama-fit-params-impl.dll", name: "llama-fit-params-impl.dll", size: 48128, sha256: "883dd5a23a7f87eebdfb7e0b55c02751274348862452b3bc2af4950caf1d8513" },
          { member: "llama-fit-params.exe", name: "llama-fit-params.exe", size: 10240, sha256: "814a3242ae2818b268c8373e8a3372f5ead1c7c29844d057e6b5d17ab59cf75f" },
          { member: "llama-perplexity-impl.dll", name: "llama-perplexity-impl.dll", size: 198656, sha256: "cb5c3edf7ffb4c99296108f87af671af4222d72ed628c9f191760e79850aca3c" },
          { member: "llama-quantize-impl.dll", name: "llama-quantize-impl.dll", size: 141312, sha256: "b27ef45ad37ee7f5de3265e5f1737e570a343265e393441ff5ba4f9adcac2439" },
          { member: "llama-server-impl.dll", name: "llama-server-impl.dll", size: 9830400, sha256: "7fa2d152a5e4af682d9c5b6d8638f348be097cd705590f8a4b17b715930ac33c" },
          { member: "llama-server.exe", name: "llama-server.exe", size: 10240, sha256: "e09daf6c409adb5d682c03eed0f215dec988c92a39f4fce130c8fa589e4d74c2" },
          { member: "llama.dll", name: "llama.dll", size: 3975680, sha256: "9443d0e13a50fd284ab1d12914488f879a64c1994fa5ef589e32dbb0c820dfb1" },
          { member: "mtmd.dll", name: "mtmd.dll", size: 3000320, sha256: "8772c41fe16a33012ab2f61e5e866f7a63e66c3138a2506bb264b7994e316681" },
        ],
        links: [
        ],
      },
    ],
  },
  {
    id: "llama.cpp-b12611-windows-nvidia", tag: "b12611", os: "windows", type: "nvidia",
    archives: [
      {
        file: "llama-b12611-bin-win-cuda-12.4-x64.zip", format: "zip", size: 357939132, sha256: "d0988ceaca4c5e09ac0e02c527dc6663b8cd1492eeebed45b77ab2d49a645a62",
        entries: 53, allBytes: 833258269,
        files: [
          { member: "LICENSE-LLVM-OpenMP", name: "LICENSE-LLVM-OpenMP", size: 19741, sha256: "fdad1758a9e1f9d5a81e18879b3406772115edc92c24bfa36b70c654f325e8e4" },
          { member: "ggml-base.dll", name: "ggml-base.dll", size: 840704, sha256: "23e78f5f1afef3aa364886653db5db802518e303c34268a3d2d843057299c002" },
          { member: "ggml-cpu-alderlake.dll", name: "ggml-cpu-alderlake.dll", size: 1496576, sha256: "7a8d247a1e58c18559829234a9fffd83e99b5d8ada9bdd793388eca720914c97" },
          { member: "ggml-cpu-cannonlake.dll", name: "ggml-cpu-cannonlake.dll", size: 1731584, sha256: "eaf1c714d1a343f9c6995752637a14d1fbe95c55f516bb428fddde408b2e214b" },
          { member: "ggml-cpu-cascadelake.dll", name: "ggml-cpu-cascadelake.dll", size: 1700352, sha256: "6da1e41a15917c14f03a6463cc35d189f02cc02e2323e6053e311000a98687f0" },
          { member: "ggml-cpu-cooperlake.dll", name: "ggml-cpu-cooperlake.dll", size: 1709568, sha256: "427f6a9e9b2af1eeefc6693fba55cd7dd72b0d7e4bbb21e3438fa103cd79f3bf" },
          { member: "ggml-cpu-haswell.dll", name: "ggml-cpu-haswell.dll", size: 1503232, sha256: "50d0e2381766cf3b760b0b08824832d499d1d2777f11003ef4ccd0235e4f6b1f" },
          { member: "ggml-cpu-icelake.dll", name: "ggml-cpu-icelake.dll", size: 1709056, sha256: "1198930875e60022a2c635a2195a41a185e7db15f3e2d65e4ac082d62d58d127" },
          { member: "ggml-cpu-ivybridge.dll", name: "ggml-cpu-ivybridge.dll", size: 1370624, sha256: "4df76f0d091d1853db5252fc96e5f583036ef4e9b211fd8332a6a1e5065be854" },
          { member: "ggml-cpu-piledriver.dll", name: "ggml-cpu-piledriver.dll", size: 1365504, sha256: "92429aea4d54645f6db42a8b8d600c48f0e0f5c59e7604c9b89592c6053e9b46" },
          { member: "ggml-cpu-sandybridge.dll", name: "ggml-cpu-sandybridge.dll", size: 1340416, sha256: "7d35ffa1756e5f85dd40f21869ad6a35c156ceaf621808dc7afa913dc837a78d" },
          { member: "ggml-cpu-sapphirerapids.dll", name: "ggml-cpu-sapphirerapids.dll", size: 1988608, sha256: "bf54ef4e30957ae6086ec2d50b71ff12b4b61d706b7724f135523fe751a9dbbc" },
          { member: "ggml-cpu-skylakex.dll", name: "ggml-cpu-skylakex.dll", size: 1722880, sha256: "c158dd1883d7c1e36b3b958c5cf213df22107d77087f5d296519761417832d8b" },
          { member: "ggml-cpu-sse42.dll", name: "ggml-cpu-sse42.dll", size: 963584, sha256: "35341927f30afdfc1ac6a50355b2010e0962a6a9ca11b3f8bc3b09c4c64ed666" },
          { member: "ggml-cpu-x64.dll", name: "ggml-cpu-x64.dll", size: 956928, sha256: "15a527be529366bdc904861d2fd3acf1091e5456eb9af0484e5e0c1490372ca1" },
          { member: "ggml-cpu-zen4.dll", name: "ggml-cpu-zen4.dll", size: 1718272, sha256: "2d302891d18eb8ae828a0ebf035f581156fa4cad235a4d26b94e971b26bd58d7" },
          { member: "ggml-cuda.dll", name: "ggml-cuda.dll", size: 767581696, sha256: "7c0f78d9f1f70c85befa13815eed02267c35a4322b454cbf787a6e5f04f50979" },
          { member: "ggml-rpc.dll", name: "ggml-rpc.dll", size: 234496, sha256: "66bc5f47dad3cf5bf73866822ba539b21db5e356d39c9b1fa0b5433a2c57924c" },
          { member: "ggml.dll", name: "ggml.dll", size: 78848, sha256: "9c54f1a33ad013b579b9e9f41afcfede2a0d48c98e412f5039f4ea5fcd46594a" },
          { member: "libomp.dll", name: "libomp.dll", size: 856064, sha256: "1e4222f195d84e7355109d778e751dfe3c085e42c947f7fe3d7853181329dd40" },
          { member: "llama-batched-bench-impl.dll", name: "llama-batched-bench-impl.dll", size: 62464, sha256: "40b66ab93ca61b824c1d984ae5f2da00705a105e83bc93aff9542b207de9e624" },
          { member: "llama-bench-impl.dll", name: "llama-bench-impl.dll", size: 408576, sha256: "2bed29ac8665d11b368761e6162ad11d9ff12fff303c75109ccc213d41bc8247" },
          { member: "llama-cli-impl.dll", name: "llama-cli-impl.dll", size: 3417088, sha256: "111ccb2ddd30340c71c930b3e0ee3987bd75a20c94bc91349638fb630d1e0569" },
          { member: "llama-common.dll", name: "llama-common.dll", size: 8622592, sha256: "c556582ec5951a5e2d4fa0fae1b166456e5c15a440f20fed6f4375abde2505a1" },
          { member: "llama-completion-impl.dll", name: "llama-completion-impl.dll", size: 140800, sha256: "02ed55af28e50a25700c33fcfb0bb4e43ca86d3fde93a6be8b971587809f09ff" },
          { member: "llama-fit-params-impl.dll", name: "llama-fit-params-impl.dll", size: 48128, sha256: "883dd5a23a7f87eebdfb7e0b55c02751274348862452b3bc2af4950caf1d8513" },
          { member: "llama-fit-params.exe", name: "llama-fit-params.exe", size: 10240, sha256: "814a3242ae2818b268c8373e8a3372f5ead1c7c29844d057e6b5d17ab59cf75f" },
          { member: "llama-perplexity-impl.dll", name: "llama-perplexity-impl.dll", size: 198656, sha256: "cb5c3edf7ffb4c99296108f87af671af4222d72ed628c9f191760e79850aca3c" },
          { member: "llama-quantize-impl.dll", name: "llama-quantize-impl.dll", size: 141312, sha256: "b27ef45ad37ee7f5de3265e5f1737e570a343265e393441ff5ba4f9adcac2439" },
          { member: "llama-server-impl.dll", name: "llama-server-impl.dll", size: 9830400, sha256: "7fa2d152a5e4af682d9c5b6d8638f348be097cd705590f8a4b17b715930ac33c" },
          { member: "llama-server.exe", name: "llama-server.exe", size: 10240, sha256: "e09daf6c409adb5d682c03eed0f215dec988c92a39f4fce130c8fa589e4d74c2" },
          { member: "llama.dll", name: "llama.dll", size: 3975680, sha256: "9443d0e13a50fd284ab1d12914488f879a64c1994fa5ef589e32dbb0c820dfb1" },
          { member: "mtmd.dll", name: "mtmd.dll", size: 3000320, sha256: "8772c41fe16a33012ab2f61e5e866f7a63e66c3138a2506bb264b7994e316681" },
        ],
        links: [
        ],
      },
      {
        file: "cudart-llama-bin-win-cuda-12.4-x64.zip", format: "zip", size: 391443627, sha256: "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
        entries: 3, allBytes: 574138880,
        files: [
          { member: "cublas64_12.dll", name: "cublas64_12.dll", size: 100033536, sha256: "e40202fe4223c1cd2d2dce7beec59e1ed61c7801bd827309183be9b50e358f4c" },
          { member: "cublasLt64_12.dll", name: "cublasLt64_12.dll", size: 473551360, sha256: "2a896460bef60ed57ef32b0875812f355a6984e671d638bb632f5e8c1d7a831f" },
          { member: "cudart64_12.dll", name: "cudart64_12.dll", size: 553984, sha256: "d28e42265da7462162a54da6b7a99ea4fa2caf8139d862bb500db875d0b32dfc" },
        ],
        links: [
        ],
      },
    ],
  },
];

/** An entry name an archive may hold at all: printable ASCII, not absolute, no backslash or colon, no empty, . or ..
 *  part. Folders end in /. Used here for the pins and by the unpacking child for every entry, kept or not. */
export function engineEntryNameOk(raw: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.length > ENGINE_MAX_NAME) return false;
  if (raw.startsWith("/") || /[\\:]/.test(raw)) return false;
  const parts = (raw.endsWith("/") ? raw.slice(0, -1) : raw).split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}
/** A name PROMPIT writes in a build's folder: one plain file name. */
export function engineFileNameOk(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/.test(name) && !name.includes("..");
}

/** What PROMPIT keeps of an archive (G3): llama-server and llama-fit-params, libraries, licence files. Every other
 *  program (llama-connect, ggml-rpc-server, llama-cli, ...) is left out. */
export function engineKeeps(name: string): boolean {
  return /^(llama-server|llama-fit-params)(\.exe)?$/.test(name) || /\.(dll|so(\.\d+)*)$/.test(name) || /^LICENSE/.test(name);
}

/** The address of one archive: the pinned host, llama.cpp's release page, the tag, the file. */
export function engineArchiveUrl(b: EngineBuild, a: EngineArchive): string {
  return LLAMA_RELEASES + b.tag + "/" + a.file;
}
/** The folder a build is kept in, under the engines folder's llama.cpp folder: one per tag and type (brief 5). */
export function engineBuildFolder(b: EngineBuild): string { return `${b.tag}-${b.type}`; }
export function engineBuildBytes(b: EngineBuild): number { return b.archives.reduce((n, a) => n + a.size, 0); }
export function engineBuildUnpacked(b: EngineBuild): number { return b.archives.reduce((n, a) => n + a.files.reduce((m, f) => m + f.size, 0), 0); }
export function engineBuild(id: unknown): EngineBuild | null { return ENGINE_CATALOG.find((b) => b.id === id) ?? null; }

/** Every way an entry could be unfit, as sentences; empty when the catalog is sound. The suite holds it to empty. */
export function engineCatalogProblems(cat: readonly EngineBuild[] = ENGINE_CATALOG): string[] {
  const bad: string[] = [];
  const ids = new Set<string>(), slots = new Set<string>();
  for (const b of cat) {
    if (!/^llama\.cpp-b\d{3,6}-(windows|linux)-(nvidia|vulkan|cpu)$/.test(b.id) || b.id !== `llama.cpp-${b.tag}-${b.os}-${b.type}`) bad.push(`${b.id}: id`);
    if (ids.has(b.id)) bad.push(`${b.id}: twice`);
    ids.add(b.id);
    if (slots.has(b.os + " " + b.type)) bad.push(`${b.id}: a second build for ${b.os} ${b.type}`);
    slots.add(b.os + " " + b.type);
    if (!b.archives.length || b.archives.length > 2) bad.push(`${b.id}: archives`);
    const names = new Set<string>();
    let unpacked = 0;
    for (const a of b.archives) {
      const want = b.os === "windows" ? "zip" : "tgz";
      if (a.format !== want || !a.file.endsWith(want === "zip" ? ".zip" : ".tar.gz")) bad.push(`${b.id}: ${a.file} is not a ${want}`);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(a.file)) bad.push(`${b.id}: ${a.file} name`);
      if (!/^[0-9a-f]{64}$/.test(a.sha256)) bad.push(`${b.id}: ${a.file} sha256`);
      if (!(a.size > 0 && a.size <= ENGINE_MAX_ARCHIVE_BYTES)) bad.push(`${b.id}: ${a.file} is over the archive ceiling`);
      if (!(a.allBytes > 0 && a.allBytes <= ENGINE_MAX_UNPACKED_BYTES)) bad.push(`${b.id}: ${a.file} unpacks over the ceiling`);
      if (!(a.entries > 0 && a.entries <= ENGINE_MAX_ENTRIES)) bad.push(`${b.id}: ${a.file} has too many entries`);
      if (!a.files.length || a.files.length > ENGINE_MAX_FILES) bad.push(`${b.id}: ${a.file} keeps too many files`);
      if (a.files.length + a.links.length > a.entries) bad.push(`${b.id}: ${a.file} keeps more than it holds`);
      let kept = 0;
      for (const f of a.files) {
        if (!engineEntryNameOk(f.member) || f.member.endsWith("/")) bad.push(`${b.id}: ${f.member}`);
        if (f.member.split("/").pop() !== f.name || !engineFileNameOk(f.name)) bad.push(`${b.id}: ${f.name} is not the member's own name`);
        if (names.has(f.name.toLowerCase())) bad.push(`${b.id}: ${f.name} is kept twice`);
        names.add(f.name.toLowerCase());
        if (!(f.size > 0 && f.size <= ENGINE_MAX_FILE_BYTES)) bad.push(`${b.id}: ${f.name} size`);
        if (!/^[0-9a-f]{64}$/.test(f.sha256)) bad.push(`${b.id}: ${f.name} sha256`);
        if (!engineKeeps(f.name)) bad.push(`${b.id}: ${f.name} is not something PROMPIT keeps`);
        kept += f.size;
      }
      if (kept > a.allBytes) bad.push(`${b.id}: ${a.file} keeps more bytes than it holds`);
      unpacked += kept;
      if (b.os === "windows" && a.links.length) bad.push(`${b.id}: a Windows archive with links`);
      for (const l of a.links) {
        if (!engineEntryNameOk(l.member) || l.member.split("/").pop() !== l.name || !engineFileNameOk(l.name)) bad.push(`${b.id}: link ${l.member}`);
        if (!engineFileNameOk(l.target) || l.target.includes("/")) bad.push(`${b.id}: link ${l.name} points outside its folder`);
        if (names.has(l.name.toLowerCase())) bad.push(`${b.id}: link ${l.name} has a kept file's name`);
        names.add(l.name.toLowerCase());
      }
    }
    // Each link's target: a kept file, or a link that ends at one (libllama.so -> libllama.so.1 -> libllama.so.1.0.0).
    const files = new Set(b.archives.flatMap((a) => a.files.map((f) => f.name)));
    const links = new Map(b.archives.flatMap((a) => a.links.map((l) => [l.name, l.target] as [string, string])));
    for (const [name] of links) {
      let t = name, hops = 0;
      while (links.has(t) && hops++ < 4) t = links.get(t)!;
      if (!files.has(t)) bad.push(`${b.id}: link ${name} does not end at a kept file`);
    }
    const exe = b.os === "windows" ? "llama-server.exe" : "llama-server";
    if (!files.has(exe)) bad.push(`${b.id}: no ${exe}`);
    if (b.type === "nvidia" && b.archives.length !== 2) bad.push(`${b.id}: the NVIDIA build needs its runtime archive`);
    if (unpacked > ENGINE_MAX_UNPACKED_BYTES * 2) bad.push(`${b.id}: unpacks too large`);
  }
  return bad;
}
