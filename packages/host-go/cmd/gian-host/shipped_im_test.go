package main

import "github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"

// shippedIM starts a test's Host on the IM that Gian ships: the one a Host takes when its
// environment doesn't choose. A config.Config written by hand leaves IMV2Enabled out and gets the
// older IM, which only a test of the older IM should do.
func shippedIM(cfg config.Config) config.Config {
	shipped, err := config.LoadFromEnv(func(k string) (string, bool) { return cfg.DataDir, k == config.EnvDataDir })
	if err != nil {
		panic(err)
	}
	cfg.IMV2Enabled = shipped.IMV2Enabled
	return cfg
}
