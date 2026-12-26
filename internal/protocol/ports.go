package protocol

import "regexp"

type PortError string

var portReason = regexp.MustCompile(`^(invalid|unavailable|(tcp|udp)/([1-9][0-9]{0,4})/(duplicate|xui|other))$`)

func (p PortError) Valid() bool { return portReason.MatchString(string(p)) }
