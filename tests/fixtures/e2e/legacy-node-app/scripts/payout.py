# Python payout worker using legacy zcashd JSON-RPC
# Ignored comment: z_importkey
import json

def get_unspent(rpc):
    return rpc.z_listunspent(1, 9999999)

def get_deltas(client):
    payload = json.dumps({"jsonrpc": "2.0", "id": "1", "method": "getaddressdeltas", "params": []})
    return client.post(payload)
