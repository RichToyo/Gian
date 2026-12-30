// A fresh connector process always starts with sequence one.
package main

import (
	"encoding/json"
	"os"

	"github.com/RichToyo/gian-proxies-go/pkg/proxysdk"
)

func main() {
	err := json.NewEncoder(os.Stdout).Encode(proxysdk.InteractionRequestedData{
		InteractionID: proxysdk.NewInteractionID(os.Args[1], 1),
		Title:         "Run command",
		Presentation:  proxysdk.InteractionPresentation{Kind: "permission"},
		Actions:       []proxysdk.InteractionAction{{ID: "allow_once", Label: "Allow once"}, {ID: "reject_once", Label: "Reject"}},
	})
	if err != nil {
		panic(err)
	}
}
