package main

import (
	"context"
	"io"
)

// Stdin can remain blocked indefinitely when the producer never closes its
// pipe. Start reading only when the validated command asks for its first byte.
// On cancellation the one-shot CLI can return and close the database without
// waiting for the producer. The copy goroutine has no access to the store.
type commandInput struct {
	ctx    context.Context
	source io.Reader
	pipe   *io.PipeReader
}

func (input *commandInput) Read(b []byte) (int, error) {
	if err := input.ctx.Err(); err != nil {
		return 0, err
	}
	if input.pipe == nil {
		reader, writer := io.Pipe()
		input.pipe = reader
		stop := context.AfterFunc(input.ctx, func() { writer.CloseWithError(input.ctx.Err()) })
		go func() {
			defer stop()
			_, err := io.Copy(writer, input.source)
			writer.CloseWithError(err)
		}()
	}
	return input.pipe.Read(b)
}

func (input *commandInput) close() {
	if input.pipe != nil {
		input.pipe.Close()
	}
}
