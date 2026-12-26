package admin

import "testing"

func TestMain(m *testing.M) {
	if argon2Time != 3 || argon2Memory != 64*1024 {
		panic("unexpected production Argon2id parameters")
	}
	argon2Time = 1
	argon2Memory = 64
	m.Run()
}
