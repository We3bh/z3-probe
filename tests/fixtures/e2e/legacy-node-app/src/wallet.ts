// TypeScript RPC wrapper for zcashd 6.20.0
/* Block comment mentioning z_exportwallet and dumpprivkey should be ignored */
export async function fetchBlockAndSweep(rpcCall: (method: string, params: unknown[]) => Promise<unknown>) {
  // Boolean verbosity hazard on Zebra
  const block = await rpcCall("getblock", ["0000000000000000", true]);
  const info = await rpcCall("getrawtransaction", ["deadbeef", 1]);
  const shielded = await rpcCall("z_shieldcoinbase", ["*", "u1target00000000000000000000000000"]);
  return { block, info, shielded };
}
