package storage

import "testing"

func TestIsSlackThemeID(t *testing.T) {
	if len(slackThemeIDs) != 28 || len(slackFamilies) != 20 || len(slackNavigationSteps) != 6 {
		t.Fatalf("themes=%d families=%d steps=%d", len(slackThemeIDs), len(slackFamilies), len(slackNavigationSteps))
	}
	for name := range slackThemeIDs {
		id := slackThemePrefix + name
		if !IsSlackThemeID(id) {
			t.Errorf("%s rejected", id)
		}
		if IsValidSkinID(id) || IsValidSkinID(name) {
			t.Errorf("%s must stay out of the skin catalog", name)
		}
	}
	for _, id := range []string{
		"slack-surprise-rose-10-lagoon-mojito-gray",
		"slack-surprise-gray-0-gray-gray-gray",
		"slack-surprise-horchata-80-tomato-paprika-campfire",
	} {
		if !IsSlackThemeID(id) {
			t.Errorf("%s rejected", id)
		}
	}
	for _, id := range []string{
		"", "slack", "slack-", "aubergine", "Slack-aubergine", "slack-Aubergine", "slack-aubergine ", "slack-unknown",
		"slack-surprise", "slack-surprise-", "slack-surprise-rose-10-lagoon-mojito",
		"slack-surprise-rose-10-lagoon-mojito-gray-gray", "slack-surprise-rose-20-lagoon-mojito-gray",
		"slack-surprise-rose-010-lagoon-mojito-gray", "slack-surprise-plum-10-lagoon-mojito-gray",
		"slack-surprise-rose-10-lagoon-mojito-plum", "slack-surprise-10-rose-lagoon-mojito-gray",
		"slack-slack-aubergine", "slack-surprise-aubergine",
	} {
		if IsSlackThemeID(id) {
			t.Errorf("%q accepted", id)
		}
	}
}

func TestSlackThemeSkinSetting(t *testing.T) {
	for _, id := range []string{"slack-aubergine", "slack-surprise-rose-10-lagoon-mojito-gray"} {
		for _, hasCustom := range []bool{false, true} {
			if !IsValidLightSkinSetting(id, hasCustom) || !IsValidDarkSkinSetting(id, hasCustom) {
				t.Errorf("%s must be valid in both slots (custom theme stored: %v)", id, hasCustom)
			}
		}
	}
	if IsValidLightSkinSetting("slack-unknown", true) || IsValidDarkSkinSetting("slack-unknown", true) {
		t.Errorf("an unknown Slack theme must be rejected")
	}
}
