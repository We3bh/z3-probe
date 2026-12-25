package main

// Go RPC watcher for zcashd 6.20.0
/* Block comment mentioning dumpprivkey should not be flagged */

type RpcRequest struct {
	Method string
	Params []any
}

type RpcCaller interface {
	Call(method string, params []any) error
}

func PollNode(caller RpcCaller) error {
	if err := caller.Call("getpeerinfo", nil); err != nil {
		return err
	}
	_ = RpcRequest{Method: "getblockchaininfo", Params: nil}
	_ = RpcRequest{Method: "getdeprecationinfo", Params: nil}
	return nil
}
