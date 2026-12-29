/** What a file that Git LFS keeps elsewhere waits for. `ready`: nothing is left to get. */
export type LfsFileState = "ready" | "pending" | "failed" | "missing";
