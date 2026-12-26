package protocol

type Invitation struct {
	Origin string
	Root   []byte
	ID     string
	Ticket string
}
type Enrollment struct {
	Ticket string
	CSR    []byte
}
