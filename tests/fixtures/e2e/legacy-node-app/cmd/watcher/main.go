package main

// Go RPC caller targeting zcashd
func pollPeerInfo(call func(method string, params []any) error) error {
	return call("getpeerinfo", nil)
}
