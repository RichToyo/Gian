package imv2

import (
	"context"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// wakePath is the way of a message to an assistant, and of what the assistant writes itself back to
// the conversation. NewRuntime decides which one runs, and nothing else in this package knows it.
type wakePath interface {
	// file stores that an assistant has to get a message and hands it over in the background. After an
	// error nothing is stored, and the message comes again.
	file(ctx context.Context, w wakeup) error
	// resume takes up what the last run left behind, of this Host's messenger or of a remote one.
	resume(ctx context.Context, remote bool)
	// retry hands a message over once more because the owner asked for it.
	retry(ctx context.Context, conversationID, messageID string, bot LocalBot) error
	// changed comes after a message was edited or deleted.
	changed(ctx context.Context, msg contract.Message)
	// say posts a message that an assistant sends itself.
	say(ctx context.Context, botID string, cmd contract.SendMessageCmd) (contract.Message, error)
	// stop ends handing over. What is still waiting is left for the next start.
	stop(ctx context.Context) error
}

// wakeup is one message for one assistant.
type wakeup struct {
	ackCovered  bool
	msg         contract.Message
	bot         LocalBot
	conv        contract.Conversation
	members     []contract.Member
	ownerID     string
	remote      bool
	attachments func() ([]map[string]any, []string) // reads the files, so not while the events wait
}

// RetryReceipt re-dispatches a wake for a specific message and local bot.
func (r *Runtime) RetryReceipt(ctx context.Context, convID, msgID, botMemberID string) ([]im.Receipt, error) {
	if r.wakeFn == nil {
		return r.ListReceipts(convID), nil
	}
	bot, ok := r.lookupLocalBot(botMemberID)
	if !ok {
		return nil, &contract.Error{Code: contract.NotFound, Message: "local bot not found"}
	}
	if err := r.path.retry(ctx, convID, msgID, bot); err != nil {
		return nil, err
	}
	return r.ListReceipts(convID), nil
}
