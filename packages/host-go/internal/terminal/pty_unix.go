//go:build darwin || linux

package terminal

/*
#cgo linux LDFLAGS: -lutil
#include <fcntl.h>
#include <sys/ioctl.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif

static int gian_openpty(int *amaster, int *aslave, unsigned short cols, unsigned short rows) {
	struct winsize ws;
	ws.ws_col = cols;
	ws.ws_row = rows;
	ws.ws_xpixel = 0;
	ws.ws_ypixel = 0;
	if (openpty(amaster, aslave, NULL, NULL, &ws) != 0) {
		return -1;
	}
	fcntl(*amaster, F_SETFD, FD_CLOEXEC);
	fcntl(*aslave, F_SETFD, FD_CLOEXEC);
	return 0;
}

static int gian_set_winsize(int fd, unsigned short cols, unsigned short rows) {
	struct winsize ws;
	ws.ws_col = cols;
	ws.ws_row = rows;
	ws.ws_xpixel = 0;
	ws.ws_ypixel = 0;
	return ioctl(fd, TIOCSWINSZ, &ws);
}
*/
import "C"

import (
	"fmt"
	"os"
)

func openPTY(cols, rows int) (master *os.File, slave *os.File, err error) {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	var mfd, sfd C.int
	if rc, errno := C.gian_openpty(&mfd, &sfd, C.ushort(cols), C.ushort(rows)); rc != 0 {
		return nil, nil, fmt.Errorf("openpty failed: %w", errno)
	}
	return os.NewFile(uintptr(mfd), "pty-master"), os.NewFile(uintptr(sfd), "pty-slave"), nil
}

func resizePTY(master *os.File, cols, rows int) error {
	if master == nil {
		return nil
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	if rc, errno := C.gian_set_winsize(C.int(master.Fd()), C.ushort(cols), C.ushort(rows)); rc != 0 {
		return fmt.Errorf("TIOCSWINSZ failed: %w", errno)
	}
	return nil
}
