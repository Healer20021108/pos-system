//! 第一次啟動時建立的商品資料（依門市菜單）。之後可在「商品設定」修改。

use crate::error::Result;
use crate::model::{BoxRules, CategoryInput, ProductInput, Variant};
use crate::store::Store;

/// 飲品規格：(溫度, 尺寸, 價格)
type V = (&'static str, &'static str, i64);

fn hot_iced(m: i64, l: i64) -> Vec<V> {
    vec![
        ("熱", "M", m),
        ("熱", "L", l),
        ("冰", "M", m),
        ("冰", "L", l),
    ]
}

pub(crate) fn insert_sample_catalog(store: &mut Store) -> Result<()> {
    // (名稱, 顏色, 可裝盒)
    let categories = [
        ("甜甜圈", "#c0504d", true),
        ("夾心貝", "#d17a22", true),
        ("蛋糕", "#b8860b", true),
        ("期間限定", "#2e8b57", true),
        ("飲品", "#4f81bd", false),
        ("包材", "#6b7280", false),
        ("物販品", "#8064a2", false),
        ("贈品", "#b0507f", false),
    ];
    let mut ids = Vec::new();
    for (i, (name, color, boxable)) in categories.iter().enumerate() {
        let c = store.save_category(&CategoryInput {
            id: None,
            name: name.to_string(),
            color: color.to_string(),
            sort_order: i as i64,
            active: true,
            boxable: *boxable,
        })?;
        ids.push(c.id);
    }
    let (donut, shell, cake, limited, drink, pack, _goods, gift) = (
        ids[0], ids[1], ids[2], ids[3], ids[4], ids[5], ids[6], ids[7],
    );

    let mut order = 0;
    let mut add =
        |category_id: i64, name: &str, price: i64, plain: bool, group: &str, variants: Vec<V>| {
            order += 1;
            store.save_product(&ProductInput {
                id: None,
                category_id,
                name: name.to_string(),
                price,
                color: None,
                sort_order: order,
                active: true,
                combo_size: 0,
                combo_category_ids: vec![],
                is_plain: plain,
                group: group.to_string(),
                short_name: String::new(),
                variants: variants
                    .into_iter()
                    .map(|(t, s, p)| Variant {
                        temp: t.to_string(),
                        size: s.to_string(),
                        price: p,
                    })
                    .collect(),
            })
        };

    // 甜甜圈
    for &(name, price) in DONUTS {
        add(donut, name, price, name == PLAIN_DONUT, "", vec![])?;
    }

    // 夾心貝
    for &(name, price) in SHELLS {
        add(shell, name, price, false, "", vec![])?;
    }

    // 蛋糕
    for &(name, price) in CAKES {
        add(cake, name, price, false, "", vec![])?;
    }

    // 期間限定
    for name in ["巧克力雪人", "莓好聖誕老人", "焦糖麋鹿", "開心果聖誕樹"] {
        add(limited, name, 60, false, "", vec![])?;
    }

    // 飲品
    add(drink, "美式咖啡", 0, false, "咖啡", hot_iced(75, 90))?;
    add(drink, "拿鐵", 0, false, "咖啡", hot_iced(95, 110))?;
    add(drink, "焦糖瑪琪朵", 0, false, "咖啡", hot_iced(110, 125))?;
    add(drink, "摩卡", 0, false, "咖啡", hot_iced(110, 125))?;
    add(
        drink,
        "卡布奇諾",
        0,
        false,
        "咖啡",
        vec![("熱", "M", 95), ("熱", "L", 110)],
    )?;
    add(
        drink,
        "可可餅乾冰沙",
        0,
        false,
        "冰沙",
        vec![("", "M", 105), ("", "L", 125)],
    )?;
    add(
        drink,
        "綜合野莓冰沙",
        0,
        false,
        "冰沙",
        vec![("", "M", 105), ("", "L", 125)],
    )?;
    add(
        drink,
        "蜜香紅茶",
        0,
        false,
        "茶類",
        vec![("熱", "L", 85), ("冰", "L", 85)],
    )?;
    add(drink, "鮮奶茶", 0, false, "茶類", hot_iced(105, 120))?;
    add(drink, "水果茶", 0, false, "茶類", vec![("熱", "L", 100)])?;
    add(
        drink,
        "經典熱巧克力",
        0,
        false,
        "其他",
        vec![("熱", "M", 110), ("熱", "L", 125)],
    )?;
    add(
        drink,
        "牛奶",
        0,
        false,
        "其他",
        vec![("熱", "M", 90), ("冰", "M", 90)],
    )?;

    // 包材
    add(pack, "2入袋", 1, false, "", vec![])?;
    add(pack, "6入袋", 3, false, "", vec![])?;
    add(pack, "12入袋", 5, false, "", vec![])?;
    add(pack, "單顆紙袋", 1, false, "", vec![])?;
    let three_box = add(pack, "三入盒", 20, false, "", vec![])?;

    // 贈品
    add(gift, "Line禮物", 5, false, "", vec![])?;
    add(gift, "第三方票券", 1, false, "", vec![])?;

    store.save_box_rules(&BoxRules {
        three_box_product_id: Some(three_box.id),
        pair_category_id: Some(limited),
        ..BoxRules::default()
    })?;
    Ok(())
}

/// 門市菜單的預設簡稱（商品按鍵可改用簡稱顯示）。
/// 唯一可裝「全原味盒」的商品（原味由程式固定，設定畫面不能更改）。
pub const PLAIN_DONUT: &str = "原味糖霜甜甜圈";

/// 門市原有的甜甜圈與預設售價。甜甜圈、夾心貝、蛋糕的品名固定，設定畫面不能修改。
pub const DONUTS: &[(&str, i64)] = &[
    (PLAIN_DONUT, 42),
    ("繽紛巧克力甜甜圈", 47),
    ("繽紛草莓甜甜圈", 47),
    ("海鹽焦糖甜甜圈", 47),
    ("杏仁白巧克力甜甜圈", 47),
    ("花生糖霜甜甜圈", 47),
    ("抹茶甜甜圈", 47),
    ("草莓糖霜甜甜圈", 47),
    ("巧克力糖霜甜甜圈", 47),
    ("肉桂糖甜甜圈", 47),
    ("可可餅乾甜甜圈", 57),
    ("榛果脆脆甜甜圈", 57),
];

/// 門市原有的夾心貝與預設售價（品名固定）。
pub const SHELLS: &[(&str, i64)] = &[
    ("微笑檸檬夾心貝", 57),
    ("紐約起士夾心貝", 57),
    ("糖霜草莓夾心貝", 57),
];

/// 門市原有的蛋糕與預設售價（品名固定）。
pub const CAKES: &[(&str, i64)] = &[
    ("香草糖霜蛋糕", 47),
    ("醇黑巧克力糖霜蛋糕", 57),
    ("核桃巧克力蛋糕", 57),
    ("靜岡抹茶蛋糕", 57),
];

/// 品名是否固定不能修改（門市原有的甜甜圈、夾心貝、蛋糕）
pub fn is_locked_name(name: &str) -> bool {
    [DONUTS, SHELLS, CAKES]
        .iter()
        .any(|list| list.iter().any(|&(n, _)| n == name))
}

pub const SHORT_NAMES: &[(&str, &str)] = &[
    ("原味糖霜甜甜圈", "原味"),
    ("巧克力糖霜甜甜圈", "巧O"),
    ("抹茶甜甜圈", "抹O"),
    ("草莓糖霜甜甜圈", "草O"),
    ("繽紛巧克力甜甜圈", "繽巧"),
    ("繽紛草莓甜甜圈", "繽草"),
    ("杏仁白巧克力甜甜圈", "杏仁"),
    ("花生糖霜甜甜圈", "花生"),
    ("海鹽焦糖甜甜圈", "海鹽"),
    ("榛果脆脆甜甜圈", "脆脆"),
    ("可可餅乾甜甜圈", "可可"),
    ("肉桂糖甜甜圈", "肉桂"),
    ("微笑檸檬夾心貝", "檸檬"),
    ("紐約起士夾心貝", "起士"),
    ("糖霜草莓夾心貝", "草貝"),
    ("香草糖霜蛋糕", "香草"),
    ("醇黑巧克力糖霜蛋糕", "巧蛋"),
    ("核桃巧克力蛋糕", "核桃"),
    ("靜岡抹茶蛋糕", "抹蛋"),
];
