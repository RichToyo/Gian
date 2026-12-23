package catalog

import "github.com/RichToyo/Gian-Dev/packages/host-go/internal/systemproxy"

// Both metadata and verified artifact downloads share the same connection pool.
var catalogTransport = systemproxy.NewTransport()
