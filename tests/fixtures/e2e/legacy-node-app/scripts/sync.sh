#!/usr/bin/env bash
# Legacy operator helper script for zcashd 6.20.0
# Commented out call should not be flagged: zcash-cli stop
zcash-cli getblockchaininfo
zcash-cli z_getbalance "zs1example000000000000000000000000000000"
zcash-cli z_sendmany "u1example0000000000000000000000000000000" '[{"address":"u1dest000000000000000000000000000000","amount":0.5}]' 1 0.0001
curl -s http://127.0.0.1:8232/rest/block/00000000.json
