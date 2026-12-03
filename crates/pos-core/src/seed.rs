//! 第一次啟動時放入的範例商品，方便直接試用。
//! 正式使用前請到「商品設定」修改或停用。

use crate::error::Result;
use crate::model::{CategoryInput, ProductInput};
use crate::store::Store;

pub(crate) fn insert_sample_catalog(store: &mut Store) -> Result<()> {
    let categories = [
        ("Ring", "#c0504d"),
        ("Shell", "#c0504d"),
        ("Cake", "#c0504d"),
        ("Mini", "#8064a2"),
        ("禮盒", "#d17a22"),
        ("飲品", "#4f81bd"),
    ];
    let mut ids = Vec::new();
    for (i, (name, color)) in categories.iter().enumerate() {
        let c = store.save_category(&CategoryInput {
            id: None,
            name: name.to_string(),
            color: color.to_string(),
            sort_order: i as i64,
            active: true,
        })?;
        ids.push(c.id);
    }
    let (ring, shell, cake, mini, gift, drink) = (ids[0], ids[1], ids[2], ids[3], ids[4], ids[5]);

    // (分類, 品名, 售價, 組合件數, 組合可挑選分類)
    let products: &[(i64, &str, i64, i64, &[i64])] = &[
        (ring, "原味糖霜", 45, 0, &[]),
        (ring, "巧克力", 50, 0, &[]),
        (ring, "草莓", 50, 0, &[]),
        (ring, "抹茶", 55, 0, &[]),
        (ring, "肉桂糖", 45, 0, &[]),
        (shell, "卡士達", 55, 0, &[]),
        (shell, "巧克力奶油", 55, 0, &[]),
        (shell, "覆盆子果醬", 55, 0, &[]),
        (cake, "經典蛋糕", 50, 0, &[]),
        (cake, "藍莓蛋糕", 55, 0, &[]),
        (mini, "迷你原味", 25, 0, &[]),
        (mini, "迷你巧克力", 28, 0, &[]),
        (gift, "原味6入盒", 240, 0, &[]),
        (gift, "綜合6入盒", 300, 6, &[ring, shell, cake]),
        (gift, "綜合12入盒", 560, 12, &[ring, shell, cake]),
        (gift, "迷你12入盒", 280, 12, &[mini]),
        (drink, "美式咖啡", 60, 0, &[]),
        (drink, "拿鐵", 80, 0, &[]),
    ];
    for (i, (cat, name, price, combo_size, sources)) in products.iter().enumerate() {
        store.save_product(&ProductInput {
            id: None,
            category_id: *cat,
            name: name.to_string(),
            price: *price,
            color: None,
            sort_order: i as i64,
            active: true,
            combo_size: *combo_size,
            combo_category_ids: sources.to_vec(),
        })?;
    }
    Ok(())
}
