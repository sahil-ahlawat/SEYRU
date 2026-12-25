package api

import (
    "context"
    "embed"
    "io/fs"
    "net/http"
    "regexp"
    "strings"
    "sync"
    "time"

    "github.com/coder/websocket"
    "github.com/go-chi/chi/v5"
)

//go:embed web/*
var webAssets embed.FS

const webHost = "seyru.varjiis.com"
var roomName = regexp.MustCompile("^[a-f0-9]{32}$")

type companionRoom struct {
    browser *websocket.Conn
    phone *websocket.Conn
    done chan struct{}
}

func registerCompanion(r chi.Router) {
    static, err := fs.Sub(webAssets, "web")
    if err != nil { panic(err) }
    files := http.FileServer(http.FS(static))
    for _, path := range []string{"/","/sw.js","/app.js","/qr.js","/app.webmanifest","/style.css","/mark.svg","/icon-180.png","/icon-192.png","/icon-512.png"} {
        r.Get(path, func(w http.ResponseWriter, req *http.Request) {
            if req.Host != webHost { http.NotFound(w,req); return }
            w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' wss://seyru.varjiis.com https://seyru.varjiis.com wss://seyruu-api.varjiis.com https://seyruu-api.varjiis.com; img-src 'self' data: blob:; media-src 'self' data: blob:; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
            w.Header().Set("Permissions-Policy","camera=(self), microphone=(self), geolocation=()")
            w.Header().Set("Referrer-Policy","no-referrer")
            if req.URL.Path=="/app.webmanifest" { w.Header().Set("Content-Type","application/manifest+json") }
            files.ServeHTTP(w,req)
        })
    }
    slots := make(chan struct{},512)
    rooms := map[string]*companionRoom{}
    var mu sync.Mutex
    r.Get("/v1/web-link",func(w http.ResponseWriter,req *http.Request){
        browser := req.Host==webHost
        origin := req.Header.Get("Origin")
        if (browser && origin!="https://"+webHost) || (!browser && (req.Host!="seyruu-api.varjiis.com" || (origin!="" && origin!="https://seyruu-api.varjiis.com"))) || req.URL.RawQuery!="" {
            w.WriteHeader(403);return
        }
        select {case slots<-struct{}{}: defer func(){<-slots}(); default:w.WriteHeader(503);return}
        conn,err:=websocket.Accept(w,req,nil)
        if err!=nil{return}
        defer conn.CloseNow()
        conn.SetReadLimit(16384)
        ctx, cancel:=context.WithTimeout(req.Context(),15*time.Minute)
        defer cancel()
        first,stop:=context.WithTimeout(ctx,5*time.Second)
        typ,b,err:=conn.Read(first)
        stop()
        if err!=nil || typ!=websocket.MessageText || !roomName.Match(b){return}
        id:=string(b)
        mu.Lock()
        room:=rooms[id]
        if browser && room==nil && len(rooms)<256 {
            room=&companionRoom{browser:conn,done:make(chan struct{})}
            rooms[id]=room
        }else if !browser && room!=nil && room.phone==nil {
            room.phone=conn
        }else{mu.Unlock();return}
        mu.Unlock()
        finish:=func(){
            mu.Lock()
            if rooms[id]==room {delete(rooms,id);close(room.done)}
            mu.Unlock()
        }
        defer finish()
        go func(){
            select{case <-room.done:case <-ctx.Done():}
            cancel()
        }()
        if browser {
            timer:=time.AfterFunc(90*time.Second,func(){
                mu.Lock()
                if rooms[id]==room && room.phone==nil {delete(rooms,id);close(room.done)}
                mu.Unlock()
            })
            defer timer.Stop()
            if conn.Write(ctx,websocket.MessageText,[]byte("waiting"))!=nil{return}
        }
        var count int
        var second int64
        for {
            typ,b,err=conn.Read(ctx)
            if err!=nil || typ!=websocket.MessageText{return}
            now:=time.Now().Unix()
            if now!=second{second=now;count=0}
            count++
            if count>12{return}
            if string(b)=="ping"{continue}
            if len(b)<40 || (browser && strings.HasPrefix(string(b),"key.")){return}
            mu.Lock()
            peer:=room.browser
            if browser{peer=room.phone}
            mu.Unlock()
            if peer==nil{return}
            write,done:=context.WithTimeout(ctx,4*time.Second)
            err=peer.Write(write,typ,b)
            done()
            if err!=nil{return}
        }
    })
}
