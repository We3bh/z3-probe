#!/usr/bin/env bash
# Legacy zcashd 6.20.0 operator automation script
# Commented calls must be ignored:
# zcash-cli stop
# zcash-cli dumpwallet /var/lib/zcash/backup.dat
set -euo pipefail

zcash-cli getblockchaininfo
zcash-cli getblock "00000000000000000000000000000000" true
zcash-cli getrawtransaction "deadbeefcafebabe" 1
zcash-cli getblocktemplate '{"capabilities":["proposal"]}'
zcash-cli -regtest addnode "127.0.0.1:18233" "add"
zcash-cli z_sendmany "u1example0000000000000000000000000000000" '[{"address":"u1dest00000000000000000000000000000000","amount":0.5}]' 1 0.0001
zcash-cli z_shieldcoinbase "*" "u1target00000000000000000000000000000000"
zcash-cli z_getbalance "zs1example000000000000000000000000000000"
zcash-cli dumpprivkey "t1Example000000000000000000000000000"
zcash-cli getmemoryinfo

curl -s http://127.0.0.1:8232/rest/block/00000000.json
curl -s http://127.0.0.1:8232/rest/tx/deadbeef.json
