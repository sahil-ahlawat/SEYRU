package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"sync/atomic"
)

// SQLSnapshot holds cumulative SQLite operation counts separated by statement type
// and whether the operation touches message storage (envelopes / delivery_dedup).
type SQLSnapshot struct {
	SelectTotal   uint64 `json:"select_total"`
	InsertTotal   uint64 `json:"insert_total"`
	UpdateTotal   uint64 `json:"update_total"`
	DeleteTotal   uint64 `json:"delete_total"`
	MessageSelect uint64 `json:"message_select"`
	MessageInsert uint64 `json:"message_insert"`
	MessageUpdate uint64 `json:"message_update"`
	MessageDelete uint64 `json:"message_delete"`
}

type sqlCounters struct {
	selectTotal   atomic.Uint64
	insertTotal   atomic.Uint64
	updateTotal   atomic.Uint64
	deleteTotal   atomic.Uint64
	messageSelect atomic.Uint64
	messageInsert atomic.Uint64
	messageUpdate atomic.Uint64
	messageDelete atomic.Uint64
}

func (c *sqlCounters) snapshot() SQLSnapshot {
	if c == nil {
		return SQLSnapshot{}
	}
	return SQLSnapshot{
		SelectTotal:   c.selectTotal.Load(),
		InsertTotal:   c.insertTotal.Load(),
		UpdateTotal:   c.updateTotal.Load(),
		DeleteTotal:   c.deleteTotal.Load(),
		MessageSelect: c.messageSelect.Load(),
		MessageInsert: c.messageInsert.Load(),
		MessageUpdate: c.messageUpdate.Load(),
		MessageDelete: c.messageDelete.Load(),
	}
}

func (c *sqlCounters) reset() {
	if c == nil {
		return
	}
	c.selectTotal.Store(0)
	c.insertTotal.Store(0)
	c.updateTotal.Store(0)
	c.deleteTotal.Store(0)
	c.messageSelect.Store(0)
	c.messageInsert.Store(0)
	c.messageUpdate.Store(0)
	c.messageDelete.Store(0)
}

func (c *sqlCounters) record(query string) {
	if c == nil {
		return
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return
	}
	upper := strings.ToUpper(q)
	// Skip explain/pragma instrumentation noise unless an explicit statement is executed.
	isMsg := strings.Contains(upper, "FROM ENVELOPES") ||
		strings.Contains(upper, "INTO ENVELOPES") ||
		strings.Contains(upper, "UPDATE ENVELOPES") ||
		strings.Contains(upper, "FROM DELIVERY_DEDUP") ||
		strings.Contains(upper, "INTO DELIVERY_DEDUP")
	switch {
	case strings.HasPrefix(upper, "SELECT"):
		c.selectTotal.Add(1)
		if isMsg {
			c.messageSelect.Add(1)
		}
	case strings.HasPrefix(upper, "INSERT"):
		c.insertTotal.Add(1)
		if isMsg {
			c.messageInsert.Add(1)
		}
	case strings.HasPrefix(upper, "UPDATE"):
		c.updateTotal.Add(1)
		if isMsg {
			c.messageUpdate.Add(1)
		}
	case strings.HasPrefix(upper, "DELETE"):
		c.deleteTotal.Add(1)
		if isMsg {
			c.messageDelete.Add(1)
		}
	}
}

func openTrackedSQLite(dsn string, counters *sqlCounters) (*sql.DB, error) {
	probe, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	baseDrv := probe.Driver()
	if dc, ok := baseDrv.(driver.DriverContext); ok {
		baseConn, err := dc.OpenConnector(dsn)
		_ = probe.Close()
		if err != nil {
			return nil, err
		}
		return sql.OpenDB(&trackedConnector{
			base:     baseDrv,
			baseConn: baseConn,
			dsn:      dsn,
			counters: counters,
		}), nil
	}
	_ = probe.Close()
	return sql.OpenDB(&trackedConnector{
		base:     baseDrv,
		dsn:      dsn,
		counters: counters,
	}), nil
}

type trackedConnector struct {
	base     driver.Driver
	baseConn driver.Connector
	dsn      string
	counters *sqlCounters
}

func (c *trackedConnector) Connect(ctx context.Context) (driver.Conn, error) {
	var conn driver.Conn
	var err error
	if c.baseConn != nil {
		conn, err = c.baseConn.Connect(ctx)
	} else {
		conn, err = c.base.Open(c.dsn)
	}
	if err != nil {
		return nil, err
	}
	return &trackedConn{Conn: conn, counters: c.counters}, nil
}

func (c *trackedConnector) Driver() driver.Driver {
	return c.base
}

type trackedConn struct {
	driver.Conn
	counters *sqlCounters
}

func (c *trackedConn) Ping(ctx context.Context) error {
	if p, ok := c.Conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *trackedConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	if bt, ok := c.Conn.(driver.ConnBeginTx); ok {
		return bt.BeginTx(ctx, opts)
	}
	return c.Conn.Begin() //nolint:staticcheck // fallback only if inner conn omits ConnBeginTx
}

func (c *trackedConn) PrepareContext(ctx context.Context, query string) (driver.Stmt, error) {
	var st driver.Stmt
	var err error
	if pc, ok := c.Conn.(driver.ConnPrepareContext); ok {
		st, err = pc.PrepareContext(ctx, query)
	} else {
		st, err = c.Conn.Prepare(query)
	}
	if err != nil {
		return nil, err
	}
	return &trackedStmt{Stmt: st, query: query, counters: c.counters}, nil
}

func (c *trackedConn) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	ec, ok := c.Conn.(driver.ExecerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	res, err := ec.ExecContext(ctx, query, args)
	if !errors.Is(err, driver.ErrSkip) {
		c.counters.record(query)
	}
	return res, err
}

func (c *trackedConn) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	qc, ok := c.Conn.(driver.QueryerContext)
	if !ok {
		return nil, driver.ErrSkip
	}
	rows, err := qc.QueryContext(ctx, query, args)
	if !errors.Is(err, driver.ErrSkip) {
		c.counters.record(query)
	}
	return rows, err
}

func (c *trackedConn) ResetSession(ctx context.Context) error {
	if sr, ok := c.Conn.(driver.SessionResetter); ok {
		return sr.ResetSession(ctx)
	}
	return nil
}

func (c *trackedConn) IsValid() bool {
	if v, ok := c.Conn.(driver.Validator); ok {
		return v.IsValid()
	}
	return true
}

type trackedStmt struct {
	driver.Stmt
	query    string
	counters *sqlCounters
}

func (s *trackedStmt) ExecContext(ctx context.Context, args []driver.NamedValue) (driver.Result, error) {
	s.counters.record(s.query)
	if es, ok := s.Stmt.(driver.StmtExecContext); ok {
		return es.ExecContext(ctx, args)
	}
	vals := make([]driver.Value, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	return s.Stmt.Exec(vals) //nolint:staticcheck // fallback only if inner stmt omits StmtExecContext
}

func (s *trackedStmt) QueryContext(ctx context.Context, args []driver.NamedValue) (driver.Rows, error) {
	s.counters.record(s.query)
	if qs, ok := s.Stmt.(driver.StmtQueryContext); ok {
		return qs.QueryContext(ctx, args)
	}
	vals := make([]driver.Value, len(args))
	for i, a := range args {
		vals[i] = a.Value
	}
	return s.Stmt.Query(vals) //nolint:staticcheck // fallback only if inner stmt omits StmtQueryContext
}
