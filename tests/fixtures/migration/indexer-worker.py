# Legacy Python indexer worker targeting zcashd 6.20.0
# Ignored comment: rpc.z_importkey("secret-extended-key-example")
import json
import urllib.request


def collect_notes_and_deltas(rpc, client):
    unspent = rpc.z_listunspent(1, 9999999)
    delta_payload = json.dumps({"jsonrpc": "2.0", "id": "1", "method": "getaddressdeltas", "params": []})
    tree_payload = json.dumps({"jsonrpc": "2.0", "id": "2", "method": "z_gettreestate", "params": ["100"]})
    client.post(delta_payload)
    client.post(tree_payload)

    with urllib.request.urlopen("http://127.0.0.1:8232/rest/headers/5/0000.json") as resp:
        headers_raw = resp.read()

    legacy_bal = rpc.z_getbalance("zs1example000000000000000000000000000000")
    return unspent, headers_raw, legacy_bal
