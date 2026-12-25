// Legacy TypeScript payout integration targeting zcashd 6.20.0
/*
 * Multi-line block comment that should be ignored:
 * await rpc.call("z_exportwallet", ["/var/lib/zcash/export.dat"]);
 * await rpc.request({ method: "setmocktime", params: [0] });
 */

export interface RpcClient {
  call(method: string, params?: unknown[]): Promise<unknown>;
  request(payload: { method: string; params?: unknown[] }): Promise<unknown>;
  z_sendmany(from: string, amounts: unknown[], minconf: number, fee: number | null): Promise<string>;
}

const NODE_ENDPOINT = "http://127.0.0.1:8232"; // trailing comment after URL: stop

export async function runLegacyPayout(rpc: RpcClient): Promise<void> {
  const statusMessage = "Please stop if you need help to generate a ping summary";
  if (statusMessage.length === 0) return;

  // Parameter hazards: boolean verbosity on getblock, ANY_TADDR + numeric fee on z_sendmany, '*' on z_shieldcoinbase
  await rpc.call("getblock", ["0000000000000000", true]);
  await rpc.request({ method: "getrawtransaction", params: ["deadbeefdeadbeef", 1, "0000000000000001"] });
  await rpc.z_sendmany("ANY_TADDR", [{ address: "u1dest00000000000000000000000000000000", amount: 0.25 }], 1, 0.0001);
  await rpc.call("z_shieldcoinbase", ["*", "u1target00000000000000000000000000000000"]);
  await rpc.call("createrawtransaction", [[], {}]);
  await rpc.call("signrawtransaction", ["0400008085202f89"]);
  void NODE_ENDPOINT;
}
