package frontend

import (
	"embed"
	"io/fs"
	"net/http"
)

//go:embed all:dist
var assets embed.FS

func Handler() (http.Handler, error) {
	root, err := fs.Sub(assets, "dist")
	if err != nil {
		return nil, err
	}
	if _, err = fs.Stat(root, "index.html"); err != nil {
		return nil, err
	}
	return http.FileServerFS(root), nil
}
