package core

import "fmt"

// ErrorKind 區分錯誤種類；錯誤訊息直接顯示給門市人員，因此使用中文並說明該怎麼處理。
type ErrorKind int

const (
	ErrInvalid ErrorKind = iota
	ErrNotFound
	ErrDB
	ErrJSON
)

type Error struct {
	Kind ErrorKind
	Msg  string
}

func (e *Error) Error() string {
	switch e.Kind {
	case ErrNotFound:
		return "找不到" + e.Msg
	case ErrDB:
		return "資料庫錯誤：" + e.Msg
	case ErrJSON:
		return "資料格式錯誤：" + e.Msg
	default:
		return e.Msg
	}
}

func invalid(format string, args ...any) error {
	if len(args) == 0 {
		return &Error{Kind: ErrInvalid, Msg: format}
	}
	return &Error{Kind: ErrInvalid, Msg: fmt.Sprintf(format, args...)}
}

func notFound(what string) error {
	return &Error{Kind: ErrNotFound, Msg: what}
}

// dbErr 把資料庫錯誤包成門市人員看得懂的訊息；已經是 *Error 的保持原樣。
func dbErr(err error) error {
	if err == nil {
		return nil
	}
	if _, ok := err.(*Error); ok {
		return err
	}
	return &Error{Kind: ErrDB, Msg: err.Error()}
}

func jsonErr(err error) error {
	if err == nil {
		return nil
	}
	return &Error{Kind: ErrJSON, Msg: err.Error()}
}
