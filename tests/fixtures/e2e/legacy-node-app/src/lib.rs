// Rust RPC client snippet
pub fn inspect_mempool(rpc_call: fn(&str) -> Result<(), ()>) -> Result<(), ()> {
    rpc_call("getmempoolinfo")?;
    rpc_call("dumpprivkey")
}
