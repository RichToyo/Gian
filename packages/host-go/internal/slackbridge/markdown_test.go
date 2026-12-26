package slackbridge

import (
	"strings"
	"testing"
	"unicode"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestBuildSlackMarkdownBlocks(t *testing.T) {
	if blocks := BuildSlackMarkdownBlocks("   \n\t  "); blocks != nil {
		t.Fatalf("expected nil blocks for whitespace-only input, got %+v", blocks)
	}
	blocks := BuildSlackMarkdownBlocks("# Title\n\nHello **world**!")
	if len(blocks) != 1 || blocks[0].Type != "markdown" || blocks[0].Text != "# Title\n\nHello **world**!" {
		t.Fatalf("unexpected blocks: %+v", blocks)
	}

	// Oversized fenced code block must split cleanly with balanced fences.
	var sb strings.Builder
	sb.WriteString("```go\n")
	for i := 0; i < 400; i++ {
		sb.WriteString("fmt.Println(\"line with enough characters to trigger clean code fence splitting\")\n")
	}
	sb.WriteString("```")
	chunks := BuildSlackMarkdownBlocks(sb.String())
	if len(chunks) < 2 {
		t.Fatalf("expected oversized code block to split into >= 2 blocks, got %d", len(chunks))
	}
	for i, blk := range chunks {
		if len(blk.Text) > maxSlackMarkdownBlockChars {
			t.Fatalf("block %d exceeds max chars: %d", i, len(blk.Text))
		}
		if !strings.HasPrefix(blk.Text, "```go\n") || !strings.HasSuffix(blk.Text, "\n```") {
			t.Fatalf("block %d missing balanced fences: %q", i, blk.Text[:min(40, len(blk.Text))])
		}
	}
}

func TestBoldSpacingAtScriptBoundaries(t *testing.T) {
	for _, script := range []string{"Han", "Hiragana", "Katakana", "Hangul"} {
		t.Run(script, func(t *testing.T) {
			for _, span := range unicode.Scripts[script].R16 {
				edge := string(rune(span.Lo))
				got := MarkdownToSlackMrkdwn(edge + "**bold**" + edge)
				if want := edge + " *bold* " + edge; got != want {
					t.Fatalf("got %q, want %q", got, want)
				}
			}
		})
	}
}

func TestMarkdownToSlackMrkdwnAndReverse(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "headings and bold/italic/strike",
			in:   "## Release Notes\n\nThis is **bold**, *italic*, ~~old~~, and `**code**`.",
			want: "*Release Notes*\n\nThis is *bold*, _italic_, ~old~, and `**code**`.",
		},
		{
			name: "links and bare url protection",
			in:   "See [Gian Docs](https://example.com/a_b) and https://example.com/foo_bar_baz.",
			want: "See <https://example.com/a_b|Gian Docs> and https://example.com/foo_bar_baz.",
		},
		{
			name: "fenced code preserved verbatim",
			in:   "Before\n```go\n// **not bold**\n```\nAfter **bold**",
			want: "Before\n```go\n// **not bold**\n```\nAfter *bold*",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := MarkdownToSlackMrkdwn(tc.in)
			if got != tc.want {
				t.Fatalf("MarkdownToSlackMrkdwn(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}

	rev := SlackMrkdwnToMarkdown("Check <https://example.com/docs|Docs> &amp; `<https://keep.me|raw>`")
	wantRev := "Check [Docs](https://example.com/docs) & `<https://keep.me|raw>`"
	if rev != wantRev {
		t.Fatalf("SlackMrkdwnToMarkdown = %q, want %q", rev, wantRev)
	}
}

func TestSlackMrkdwnToMarkdown(t *testing.T) {
	for _, tc := range []struct{ name, in, want string }{
		{
			"line breaks and lists",
			"*Status*\r\nNext steps:\n- _Build_\n- ~Wait~\n  • :point_right: *Ship*\n\n1. First\n2. Second",
			"**Status**\nNext steps:\n- *Build*\n- ~~Wait~~\n  - 👉 **Ship**\n\n1. First\n2. Second",
		},
		{
			"emoji and unknown workspace shortcodes",
			":point_right::white_check_mark: :warning: :question: :+1: :-1: :thumbsup: :team_logo: :_custom_:",
			"👉✅ ⚠️ ❓ 👍 👎 👍 :team_logo: :_custom_:",
		},
		{
			"protected code",
			"Use `*bold* _raw_ ~raw~ :+1:` and *this*\n```go\n*bold* :warning: <https://example.org|raw>\n```\n_Italic_",
			"Use `*bold* _raw_ ~raw~ :+1:` and **this**\n```go\n*bold* :warning: <https://example.org|raw>\n```\n*Italic*",
		},
		{
			"URLs and Slack links",
			"https://example.org/_a_/*b*/~c~/:fire: <https://example.org/_a_?x=1&amp;y=2|Docs> *after*",
			"https://example.org/_a_/*b*/~c~/:fire: [Docs](https://example.org/_a_?x=1&y=2) **after**",
		},
		{
			"emphasis around URLs and code",
			"*https://example.org/_path_/:fire:* _<https://example.org/~me|Docs>_ ~`a_b :fire:`~",
			"**https://example.org/_path_/:fire:** *[Docs](https://example.org/~me)* ~~`a_b :fire:`~~",
		},
		{
			"literal markers, identifiers and existing Markdown",
			"* item_name_here\n* **already bold** and ~~deleted~~\n*open\nclose*\n*bold _and italic_*",
			"* item_name_here\n* **already bold** and ~~deleted~~\n*open\nclose*\n**bold *and italic***",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := SlackMrkdwnToMarkdown(tc.in); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMentionsBidirectionalRewrite(t *testing.T) {
	members := []MemberProfile{
		{ID: "bot_alpha", Kind: c.Bot, Handle: "alpha", DisplayName: "Alpha Bot"},
		{ID: "bot_alpha2", Kind: c.Bot, Handle: "alpha-pro", DisplayName: "Alpha Bot Pro"},
	}
	botApps := []BotAppConfig{
		{BotID: "alpha", GianMemberID: "bot_alpha", DisplayName: "Alpha Bot", SlackBotUserID: "U_ALPHA"},
		{BotID: "alpha2", GianMemberID: "bot_alpha2", DisplayName: "Alpha Bot Pro", SlackBotUserID: "U_ALPHA_PRO"},
	}

	body, actors := ResolveSlackMentions("Hi <@U_ALPHA_PRO> and `@alpha` plus @Alpha Bot!", members, botApps)
	if !strings.Contains(body, "@Alpha Bot Pro") || !strings.Contains(body, "`@alpha`") {
		t.Fatalf("unexpected rewritten body: %q", body)
	}
	if len(actors) != 2 {
		t.Fatalf("expected 2 resolved actors, got %+v", actors)
	}

	out := RewriteGianMentionsForSlack("Ping @Alpha Bot Pro and `@Alpha Bot` and @alpha!", members, botApps)
	wantOut := "Ping <@U_ALPHA_PRO> and `@Alpha Bot` and <@U_ALPHA>!"
	if out != wantOut {
		t.Fatalf("RewriteGianMentionsForSlack = %q, want %q", out, wantOut)
	}
}

func TestBuildSlackMarkdownBlocksNormalizesOrderedListsAndBoldFlanking(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "loose_flat_ordered_list_collapses_blank_lines",
			in:   "Intro:\n\n1. First item\n\n2. Second item\n\n3. Third item\n\nOutro.",
			want: "Intro:\n\n1. First item\n2. Second item\n3. Third item\n\nOutro.",
		},
		{
			name: "tight_flat_ordered_list_unchanged",
			in:   "1. Alpha\n2. Beta\n3. Gamma",
			want: "1. Alpha\n2. Beta\n3. Gamma",
		},
		{
			name: "ordered_list_with_nested_sub_bullets_escapes_top_markers",
			in:   "1. First\n   - Sub A\n   - Sub B\n\n2. Second\n   - Sub C\n3. Third",
			want: "1\\. First\n   - Sub A\n   - Sub B\n2\\. Second\n   - Sub C\n3\\. Third",
		},
		{
			name: "standalone_ordered_item_starting_above_one_escapes_marker",
			in:   "Paragraph break\n\n2. Continue here\n3. Next step",
			want: "Paragraph break\n\n2\\. Continue here\n3\\. Next step",
		},
		{
			name: "ordered_list_split_by_fenced_code_preserves_second_number",
			in:   "1. Run command:\n```sh\necho hi\n```\n2. Check output",
			want: "1. Run command:\n```sh\necho hi\n```\n2\\. Check output",
		},
		{
			name: "bold_inline_code_followed_by_unicode_punctuation",
			in:   "Use **`PortalMenu`**\u2045auto flip\u2046 and **host `gian-host`**\u2026ok, **`5901`**\u2013next **`5902`**",
			want: "Use **`PortalMenu`** \u2045auto flip\u2046 and **host `gian-host`** \u2026ok, **`5901`** \u2013next **`5902`**",
		},
		{
			name: "bold_currency_symbol_after_ellipsis",
			in:   "**Plan**\u2026**$10 / mo**",
			want: "**Plan**\u2026 **$10 / mo**",
		},
		{
			name: "bold_inline_code_inside_unicode_brackets",
			in:   "Text\u2045**`Alpha`, `Beta`**\u2046Test",
			want: "Text\u2045 **`Alpha`, `Beta`** \u2046Test",
		},
		{
			name: "bold_guillemets_and_smart_quotes_flanking",
			in:   "Text**\u00abquoted\u00bb**Text and **\u201csmart\u201d**Text",
			want: "Text **\u00abquoted\u00bb** Text and **\u201csmart\u201d** Text",
		},
		{
			name: "bold_with_inner_inline_code_containing_stars",
			in:   "**keep `**raw**` code**\u2026ok",
			want: "**keep `**raw**` code**\u2026ok",
		},
		{
			name: "normal_bold_and_ascii_punct_unchanged",
			in:   "Hello **world**! Check **`code`**! (**\"ok\"**) and **Text**\u2026Details",
			want: "Hello **world**! Check **`code`**! (**\"ok\"**) and **Text**\u2026Details",
		},
		{
			name: "fenced_code_and_inline_code_untouched",
			in:   "Inline `**$10**\u2026` stays raw.\n```markdown\n1. One\n\n2. Two\n\n**`code`**\u2026\n```",
			want: "Inline `**$10**\u2026` stays raw.\n```markdown\n1. One\n\n2. Two\n\n**`code`**\u2026\n```",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			blocks := BuildSlackMarkdownBlocks(tc.in)
			if len(blocks) != 1 {
				t.Fatalf("expected 1 block, got %d (%+v)", len(blocks), blocks)
			}
			if blocks[0].Text != tc.want {
				t.Fatalf("BuildSlackMarkdownBlocks mismatch:\n  in:   %q\n  got:  %q\n  want: %q", tc.in, blocks[0].Text, tc.want)
			}
		})
	}
}
