// Clean Z3-native application using only Zebra + Zallet new RPCs and modern replacements
export interface Z3Client {
  call(method: string, params?: unknown[]): Promise<unknown>;
}

export async function runCleanZ3Check(zebra: Z3Client, zallet: Z3Client): Promise<void> {
  await zebra.call("getbestblockheightandhash", []);
  await zebra.call("getstandardfee", []);
  await zebra.call("getblockcount", []);
  await zallet.call("getwalletstatus", []);
  await zallet.call("z_getbalanceforaccount", ["00000000-0000-0000-0000-000000000000"]);
  await zallet.call("pczt_create", []);
}
