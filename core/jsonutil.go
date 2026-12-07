package core

import (
	"bytes"
	"encoding/json"
	"reflect"
)

// MarshalJSON 轉成 JSON：空的清單一律輸出 `[]`（不是 null），格式與舊版 Rust 端相同，
// 畫面端與資料庫中既有的 JSON 都可直接沿用。
func MarshalJSON(v any) ([]byte, error) {
	rv := reflect.ValueOf(v)
	if rv.IsValid() {
		cp := reflect.New(rv.Type()).Elem()
		cp.Set(rv)
		fillNilSlices(cp)
		v = cp.Interface()
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func toJSON(v any) (string, error) {
	b, err := MarshalJSON(v)
	if err != nil {
		return "", jsonErr(err)
	}
	return string(b), nil
}

// fillNilSlices 把可修改的值中所有 nil 清單換成空清單（會一併處理指標、結構與清單內的元素）。
func fillNilSlices(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		// 同樣複製一份，不改動呼叫端指向的資料
		if !v.IsNil() && v.CanSet() {
			p := reflect.New(v.Elem().Type())
			p.Elem().Set(v.Elem())
			fillNilSlices(p.Elem())
			v.Set(p)
		}
	case reflect.Interface:
		if !v.IsNil() {
			inner := reflect.New(v.Elem().Type()).Elem()
			inner.Set(v.Elem())
			fillNilSlices(inner)
			v.Set(inner)
		}
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			if f := v.Field(i); f.CanSet() {
				fillNilSlices(f)
			}
		}
	case reflect.Map:
		// 不改動呼叫端的 map：複製一份再處理每個值
		if !v.IsNil() && v.CanSet() {
			m := reflect.MakeMapWithSize(v.Type(), v.Len())
			iter := v.MapRange()
			for iter.Next() {
				val := reflect.New(iter.Value().Type()).Elem()
				val.Set(iter.Value())
				fillNilSlices(val)
				m.SetMapIndex(iter.Key(), val)
			}
			v.Set(m)
		}
	case reflect.Slice:
		if v.IsNil() {
			if v.Type().Elem().Kind() != reflect.Uint8 {
				v.Set(reflect.MakeSlice(v.Type(), 0, 0))
			}
			return
		}
		for i := 0; i < v.Len(); i++ {
			fillNilSlices(v.Index(i))
		}
	}
}
