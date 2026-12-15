package proxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"unicode/utf8"
)

// NDJSONReader reads newline-delimited UTF-8 JSON frames up to maxLineBytes
// (default MaxNDJSONLineBytes = 16 MiB) without bufio.Scanner's 64 KiB cap,
// enforcing the byte cap incrementally on every read chunk even without a trailing newline (P2-01).
type NDJSONReader struct {
	r            io.Reader
	maxLineBytes int
	pending      []byte
	scratch      []byte
}

// NewNDJSONReader constructs a large-line safe incremental NDJSON reader.
func NewNDJSONReader(r io.Reader, maxLineBytes int) *NDJSONReader {
	if maxLineBytes <= 0 {
		maxLineBytes = MaxNDJSONLineBytes
	}
	scratchSize := 64 * 1024
	if maxLineBytes+2 < scratchSize {
		scratchSize = maxLineBytes + 2
	}
	if scratchSize < 64 {
		scratchSize = 64
	}
	return &NDJSONReader{
		r:            r,
		maxLineBytes: maxLineBytes,
		scratch:      make([]byte, scratchSize),
	}
}

// ReadLine reads the next newline-delimited frame, stripping an optional single
// trailing '\r', enforcing maxLineBytes incrementally on every byte arriving over
// the stream (P2-01), and enforcing fatal UTF-8 validation.
func (r *NDJSONReader) ReadLine() ([]byte, error) {
	var line []byte
	consume := func(chunk []byte) ([]byte, bool, error) {
		if idx := bytes.IndexByte(chunk, '\n'); idx >= 0 {
			part := chunk[:idx]
			r.pending = append(r.pending[:0], chunk[idx+1:]...)
			if len(line)+len(part) > r.maxLineBytes+1 {
				return nil, true, fmt.Errorf("%w: NDJSON frame exceeds %d bytes", ErrProtocolViolation, r.maxLineBytes)
			}
			line = append(line, part...)
			out, err := validateNDJSONLine(line, r.maxLineBytes)
			return out, true, err
		}
		nextLen := len(line) + len(chunk)
		if nextLen > r.maxLineBytes+1 {
			return nil, true, fmt.Errorf("%w: NDJSON frame exceeds %d bytes", ErrProtocolViolation, r.maxLineBytes)
		}
		// P2-01: At exact maxLineBytes+1 without '\n', only a trailing '\r' (for CRLF) is permitted.
		if nextLen == r.maxLineBytes+1 && (len(chunk) == 0 || chunk[len(chunk)-1] != '\r') {
			return nil, true, fmt.Errorf("%w: NDJSON frame exceeds %d bytes", ErrProtocolViolation, r.maxLineBytes)
		}
		line = append(line, chunk...)
		return nil, false, nil
	}

	if len(r.pending) > 0 {
		cur := r.pending
		r.pending = nil
		if out, done, err := consume(cur); done {
			return out, err
		}
	}

	for {
		rem := (r.maxLineBytes + 2) - len(line)
		if rem <= 0 {
			return nil, fmt.Errorf("%w: NDJSON frame exceeds %d bytes", ErrProtocolViolation, r.maxLineBytes)
		}
		if rem > len(r.scratch) {
			rem = len(r.scratch)
		}
		n, err := r.r.Read(r.scratch[:rem])
		if n > 0 {
			if out, done, cerr := consume(r.scratch[:n]); done {
				return out, cerr
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if len(line) == 0 {
					return nil, io.EOF
				}
				return validateNDJSONLine(line, r.maxLineBytes)
			}
			return nil, err
		}
	}
}

func validateNDJSONLine(line []byte, maxBytes int) ([]byte, error) {
	if len(line) > 0 && line[len(line)-1] == '\r' {
		line = line[:len(line)-1]
	}
	if len(line) > maxBytes {
		return nil, fmt.Errorf("%w: NDJSON frame exceeds %d bytes", ErrProtocolViolation, maxBytes)
	}
	if !utf8.Valid(line) {
		return nil, fmt.Errorf("%w: invalid UTF-8 in NDJSON frame", ErrProtocolViolation)
	}
	out := make([]byte, len(line))
	copy(out, line)
	return out, nil
}

// NDJSONWriter serializes JSON frames followed by '\n' with mutex serialization.
type NDJSONWriter struct {
	mu           sync.Mutex
	w            io.Writer
	maxLineBytes int
}

// NewNDJSONWriter constructs a synchronized NDJSON writer.
func NewNDJSONWriter(w io.Writer, maxLineBytes int) *NDJSONWriter {
	if maxLineBytes <= 0 {
		maxLineBytes = MaxNDJSONLineBytes
	}
	return &NDJSONWriter{
		w:            w,
		maxLineBytes: maxLineBytes,
	}
}

// WriteFrame marshals v as compact JSON (HTML unescaped) and writes a single '\n'-terminated line.
func (w *NDJSONWriter) WriteFrame(v any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return err
	}
	raw := buf.Bytes()
	if len(raw) == 0 || raw[len(raw)-1] != '\n' {
		raw = append(raw, '\n')
	}
	if len(raw)-1 > w.maxLineBytes {
		return fmt.Errorf("%w: outbound NDJSON frame exceeds %d bytes", ErrProtocolViolation, w.maxLineBytes)
	}

	w.mu.Lock()
	defer w.mu.Unlock()
	_, err := w.w.Write(raw)
	return err
}
