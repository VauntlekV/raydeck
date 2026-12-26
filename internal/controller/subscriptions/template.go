package subscriptions

import (
	"encoding/json"
	"strings"
)

// JSON flow collections are YAML and keep server names and secrets quoted.
func applyTemplate(template string, list []Client, proxies []map[string]any) []byte {
	const token = "{{ALL_PROXIES}}"
	data, _ := json.Marshal(proxies)
	names := make([]string, len(list))
	for i, c := range list {
		b, _ := json.Marshal(c.Name)
		names[i] = string(b)
	}
	lines := strings.Split(template, "\n")
	found := false
	for i, line := range lines {
		if strings.TrimSpace(line) == token && strings.TrimSpace(line) == line {
			found = true
			lines[i] = "proxies: " + string(data)
			continue
		}
		if strings.HasPrefix(line, "proxies:") {
			found = true
			lines[i] = "proxies: " + string(data)
			if i+1 < len(lines) {
				next := strings.TrimSpace(lines[i+1])
				if next == token || next == "- "+token {
					lines[i+1] = ""
				}
			}
			continue
		}
		if strings.TrimSpace(line) == "- "+token {
			indent, _, _ := strings.Cut(line, "-")
			items := make([]string, len(names))
			for j, name := range names {
				items[j] = indent + "- " + name
			}
			lines[i] = strings.Join(items, "\n")
			continue
		}
		replacement := "[" + strings.Join(names, ", ") + "]"
		if strings.Contains(line, "["+token+"]") {
			replacement = strings.Join(names, ", ")
		}
		lines[i] = strings.ReplaceAll(line, token, replacement)
	}
	body := strings.Join(lines, "\n")
	if !found {
		body = "proxies: " + string(data) + "\n" + body
	}
	return []byte(body)
}
