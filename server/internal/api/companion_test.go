package api

import (
    "net/http"
    "net/http/httptest"
    "testing"

    "github.com/go-chi/chi/v5"
)

func TestCompanionHosts(t *testing.T) {
    r := chi.NewRouter()
    registerCompanion(r)
    for _, tc := range []struct{ host,path string; want int }{
        {webHost,"/",200}, {webHost,"/app.webmanifest",200}, {webHost,"/sw.js",200},
        {webHost,"/v1/web-link",403}, {"untrusted.invalid","/v1/web-link",403},
        {"seyruu-api.varjiis.com","/app.js",404}, {webHost,"/admin",404},
    } {
        w := httptest.NewRecorder()
        req := httptest.NewRequest(http.MethodGet,"https://"+tc.host+tc.path,nil)
        r.ServeHTTP(w,req)
        if w.Code != tc.want {t.Errorf("%s%s returned %d, want %d",tc.host,tc.path,w.Code,tc.want)}
    }
}
