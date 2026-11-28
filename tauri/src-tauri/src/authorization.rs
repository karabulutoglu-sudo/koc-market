use crate::store::{Kv, Op};
use ring::{pbkdf2, rand::{SecureRandom, SystemRandom}};
use serde::Serialize;
use serde_json::{json, Number, Value};
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;
use std::time::{Duration, Instant};

const PIN: &str = "koc-admin-pin";
const RECOVERY: [&str; 3] = ["-shadow", "-emergency", "-emergency-ts"];
const PRODUCT: &str = "koc-prods";
const SALE: &str = "koc-sales";
const CARI: &str = "koc-cari-state";
const HELD: &str = "koc-held";
const BACKUPS: &str = "koc-backups";
const CATEGORY: &str = "koc-category-tree";
const STOCK: &str = "koc-operational-settings";
const MARKER: &str = "koc-atomic-last-operation";
fn pin_rounds() -> NonZeroU32 { NonZeroU32::new(210_000).expect("PIN iteration count") }
const ADMIN_REQUIRED: &str = "Yönetici yetkisi gerekli veya kayıt geçersiz.";

#[derive(Default)]
pub struct AdminSession {
    until: Option<Instant>,
    retry_at: Option<Instant>,
    failures: u8,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub ok: bool,
    remaining_ms: u64,
    retry_ms: u64,
}

impl AdminSession {
    pub fn status(&self, ok: bool) -> Status {
        let now = Instant::now();
        let ms = |value: Option<Instant>| value.map_or(0, |time| time.saturating_duration_since(now).as_millis() as u64);
        Status { ok, remaining_ms: ms(self.until), retry_ms: ms(self.retry_at) }
    }

    pub fn authenticated(&self) -> bool {
        self.until.is_some_and(|until| until > Instant::now())
    }

    pub fn lock(&mut self) {
        self.until = None;
    }

    pub fn open(&mut self) {
        self.until = Some(Instant::now() + Duration::from_secs(300));
    }

    pub fn check(&mut self, mem: &Kv, pin: &str) -> Result<Option<PinCheck>, String> {
        if self.status(false).retry_ms > 0 {
            return Ok(None);
        }
        let raw = mem.get(PIN).map(String::as_str);
        let quoted: Option<String> = raw.filter(|s| s.starts_with('"')).and_then(|s| serde_json::from_str(s).ok());
        let stored = quoted.as_deref().or(raw);
        let verified = match stored.and_then(|s| s.strip_prefix("pbkdf2:")) {
            Some(fields) => {
                let (salt, expected) = fields.split_once(':').ok_or("PIN kaydı geçersiz.")?;
                let salt = unhex::<16>(salt).ok_or("PIN kaydı geçersiz.")?;
                let expected = unhex::<32>(expected).ok_or("PIN kaydı geçersiz.")?;
                valid_pin(pin) && pbkdf2::verify(pbkdf2::PBKDF2_HMAC_SHA256, pin_rounds(), &salt, pin.as_bytes(), &expected).is_ok()
            }
            None => valid_pin(pin) && pin == stored.unwrap_or("1234"),
        };
        if !verified {
            self.failures = self.failures.saturating_add(1);
            if self.failures >= 3 {
                self.retry_at = Some(Instant::now() + Duration::from_secs(5));
            }
            return Ok(None);
        }
        self.failures = 0;
        self.retry_at = None;
        let migrate = !stored.is_some_and(|s| s.starts_with("pbkdf2:"));
        let mut ops = if migrate { pin_ops(pin)? } else { Vec::new() };
        if !migrate {
            ops.extend(RECOVERY.iter().map(|suffix| format!("{PIN}{suffix}"))
                .filter(|key| mem.contains_key(key)).map(remove));
        }
        Ok(Some(PinCheck { migration: ops }))
    }
}

pub struct PinCheck {
    pub migration: Vec<Op>,
}

pub fn valid_pin(pin: &str) -> bool {
    pin.len() == 4 && pin.bytes().all(|byte| byte.is_ascii_digit())
}

fn unhex<const N: usize>(value: &str) -> Option<[u8; N]> {
    if value.len() != N * 2 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0; N];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&value[2*i..2*i+2], 16).ok()?;
    }
    Some(out)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn pin_ops(pin: &str) -> Result<Vec<Op>, String> {
    if !valid_pin(pin) { return Err("PIN dört haneli olmalı.".into()); }
    let mut salt = [0; 16];
    SystemRandom::new().fill(&mut salt).map_err(|_| "PIN tuzu oluşturulamadı.")?;
    let mut digest = [0; 32];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, pin_rounds(), &salt, pin.as_bytes(), &mut digest);
    let raw = format!("pbkdf2:{}:{}", hex(&salt), hex(&digest));
    let mut ops = vec![set(PIN, raw)];
    ops.extend(RECOVERY.iter().map(|suffix| remove(format!("{PIN}{suffix}"))));
    Ok(ops)
}

pub fn pin_key(key: &str) -> bool {
    key == PIN || RECOVERY.iter().any(|suffix| key.strip_suffix(suffix) == Some(PIN))
}

fn set(key: impl Into<String>, value: impl Into<String>) -> Op {
    Op { key: key.into(), op: "set".into(), val: Some(value.into()) }
}

fn remove(key: String) -> Op {
    Op { key, op: "del".into(), val: None }
}

fn raw_json(raw: Option<&str>) -> Option<Value> {
    serde_json::from_str(raw?).ok()
}

fn read(mem: &Kv, key: &str) -> Option<Value> {
    raw_json(mem.get(key).map(String::as_str))
}

// JSON.stringify serializes integral JavaScript numbers without a decimal point.
// Only equate floating and integer representations inside JavaScript's safe range.
fn integral_float(number: &Number) -> Option<i64> {
    if !number.is_f64() { return None; }
    let float = number.as_f64()?;
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    (float.fract() == 0.0 && (-MAX_SAFE..=MAX_SAFE).contains(&float)).then(|| float as i64)
}

fn exact_i64(value: &Value) -> Option<i64> {
    let Value::Number(number) = value else { return None; };
    number.as_i64().or_else(|| integral_float(number))
}

fn json_equivalent(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a == b ||
            integral_float(a).is_some_and(|n| b.as_i64() == Some(n)) ||
            integral_float(b).is_some_and(|n| a.as_i64() == Some(n)),
        (Value::Array(a), Value::Array(b)) => same_values(a, b),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() &&
            a.iter().all(|(key, value)| b.get(key).is_some_and(|other| json_equivalent(value, other))),
        _ => left == right,
    }
}

fn same_values(left: &[Value], right: &[Value]) -> bool {
    left.len() == right.len() && left.iter().zip(right).all(|(a, b)| json_equivalent(a, b))
}

fn starts_with_values(values: &[Value], prefix: &[Value]) -> bool {
    values.get(..prefix.len()).is_some_and(|start| same_values(start, prefix))
}

fn raw_equivalent(current: &str, proposed: &str) -> bool {
    current == proposed || match (raw_json(Some(current)), raw_json(Some(proposed))) {
        (Some(a), Some(b)) => json_equivalent(&a, &b),
        _ => false,
    }
}

fn normalized_barcode(barcode: &str) -> String {
    barcode.chars().filter(|c| !c.is_whitespace() && !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{feff}')).collect()
}

pub fn startup_migrations(mem: &Kv, html: &str, at: i64) -> Result<Vec<Op>, String> {
    let mut ops = Vec::new();
    let existing = recover(mem, PRODUCT, Value::is_array, &mut ops)?;
    let sales = recover(mem, SALE, Value::is_array, &mut ops)?;
    let held = recover(mem, HELD, Value::is_array, &mut ops)?;
    recover(mem, CARI, Value::is_object, &mut ops)?;
    recover(mem, "koc-business-settings", Value::is_object, &mut ops)?;
    recover(mem, "koc-user-settings", Value::is_object, &mut ops)?;
    let mut products = match existing.clone() {
        Some(value) => value,
        None if mem.contains_key("koc-ulker-v6-yuklendi") || sales.is_some() || held.is_some() => json!([]),
        None => {
            let seed = html.split_once("const ULKER_URUNLER =[").and_then(|(_, tail)| tail.split_once("\n];"));
            let seed = seed.ok_or("Paketin başlangıç kataloğu bulunamadı.")?.0;
            serde_json::from_str(&format!("[{seed}]")).map_err(|_| "Başlangıç kataloğu okunamadı.")?
        }
    };
    for key in ["koc-migrated-to-disk-v1", "koc-ulker-v6-yuklendi", "koc-kat-birlesim-v1",
        "koc-barcode-cleanup-v1", "koc-kdv-migrated-v1", "koc-kdv-sigara-fix-v10", "koc-category-tree-native-v1"] {
        if !mem.contains_key(key) { ops.push(set(key, "1")); }
    }

    let merge = !mem.contains_key("koc-kat-birlesim-v1");
    let clean = !mem.contains_key("koc-barcode-cleanup-v1");
    let fill_vat = !mem.contains_key("koc-kdv-migrated-v1");
    let fix_tobacco = !mem.contains_key("koc-kdv-sigara-fix-v10");
    let migrate_tree = !mem.contains_key("koc-category-tree-native-v1");
    let settings = recover(mem, STOCK, Value::is_object, &mut ops)?;
    let default_vat = settings.and_then(|v| v.get("defaultVat").cloned()).filter(Value::is_number).unwrap_or(json!(20));
    let old_tree = recover(mem, CATEGORY, Value::is_object, &mut ops)?;
    let mut categories = old_tree.as_ref().and_then(|v| v["categories"].as_array()).cloned().unwrap_or_default();
    let rows = products.as_array_mut().ok_or("Başlangıç kataloğu geçersiz.")?;
    for p in rows.iter_mut().filter(|v| v.is_object()) {
        if clean {
            if let Some(b) = p["b"].as_str() {
                let next = normalized_barcode(b);
                if !next.is_empty() && next != b { p["b"] = json!(next); }
            }
        }
        if merge && matches!(p["c"].as_str(), Some("Bisküvi" | "Çikolata" | "Kraker" | "Bar" | "Gofret" |
            "Kek" | "Şekerleme" | "Fırın" | "Süt" | "Gıda" | "Temizlik" | "Diğer")) {
            p["c"] = json!("Atıştırmalık");
        }
        let category = p["c"].as_str().unwrap_or("");
        let zero = matches!(category, "Sigara" | "Tütün");
        if (fix_tobacco && zero) || (fill_vat && p["k"].is_null()) {
            p["k"] = match category {
                "Sigara" | "Tütün" => json!(0),
                "Temel Gıda" | "Ekmek" | "Süt" | "Süt Ürünleri" | "Sebze" | "Meyve" => json!(1),
                "Atıştırmalık" | "Bar" | "Kraker" | "Bisküvi" | "Çikolata" | "Gofret" | "Kek" |
                "Kuruyemiş" | "Şekerleme" | "Dondurma" | "İçecek" => json!(10),
                _ => default_vat.clone(),
            };
        }
    }
    if migrate_tree {
        let names = ["Atıştırmalık", "Sigara", "Otomotiv Ürünleri", "Muhtelif Ürünler", "İçecek", "Dondurma", "Kuruyemiş"];
        let mut category_ids: HashSet<String> = categories.iter().filter_map(|c| c["id"].as_str().map(str::to_string)).collect();
        let mut ids: HashMap<String, Value> = categories.iter().filter_map(|c| c["name"].as_str()
            .filter(|_| c["active"] != json!(false)).map(|name| (name.to_string(), c["id"].clone()))).collect();
        let mut serial = 0;
        for name in names.into_iter().chain(rows.iter().filter_map(|p| p["c"].as_str())) {
            let name = name.trim();
            if name.is_empty() || ids.contains_key(name) { continue; }
            let id = loop {
                serial += 1;
                let id = format!("cat-native-{serial}");
                if category_ids.insert(id.clone()) { break id; }
            };
            ids.insert(name.to_string(), json!(&id));
            categories.push(json!({"id":id,"name":name,"parentId":null,"active":true,"createdAt":at}));
        }
        for p in rows.iter_mut().filter(|v| v.is_object()) {
            if p["cid"].as_str().is_some_and(|id| category_ids.contains(id)) { continue; }
            if let Some(id) = p["c"].as_str().and_then(|name| ids.get(name)) { p["cid"] = id.clone(); }
        }
        let tree = json!({"schemaVersion":1,"categories":categories});
        if old_tree.as_ref() != Some(&tree) {
            for key in [CATEGORY, "koc-category-tree-shadow", "koc-category-tree-emergency"] {
                ops.push(set(key, tree.to_string()));
            }
        }
    }
    if existing.as_ref() != Some(&products) || !read(mem, PRODUCT).is_some_and(|v| v.is_array()) {
        for key in [PRODUCT, "koc-prods-shadow", "koc-prods-emergency"] {
            ops.push(set(key, products.to_string()));
        }
        // Eski oran/ürün anahtarları yazılmadan önce kendi değerleri bir kurtarma kopyasında kalır.
        if let Some(before) = existing {
            let mut backups = read(mem, BACKUPS).and_then(|b| b.as_array().cloned()).unwrap_or_default();
            let snapshot = json!({"ts":at,"reason":"Yerel başlangıç bakımı öncesi","products":before,
                "sales":sales.unwrap_or(json!([])), "heldSales":held.unwrap_or(json!([])),
                "categoryState": old_tree, "v":4});
            let mut snapshot = snapshot.as_object().unwrap().clone();
            snapshot.retain(|_, value| !value.is_null());
            backups.insert(0, Value::Object(snapshot));
            backups.truncate(10);
            ops.push(set(BACKUPS, Value::Array(backups).to_string()));
        }
    }
    Ok(ops)
}

fn recover(mem: &Kv, key: &str, valid: fn(&Value) -> bool, ops: &mut Vec<Op>) -> Result<Option<Value>, String> {
    let keys = [key.to_string(), format!("{key}-shadow"), format!("{key}-emergency")];
    for candidate in &keys {
        if let Some(value) = read(mem, candidate).filter(valid) {
            if candidate != key {
                ops.push(set(key,mem.get(candidate).unwrap().clone()));
            }
            return Ok(Some(value));
        }
    }
    if keys.iter().any(|candidate| mem.contains_key(candidate)) {
        return Err(format!("Kayıtlı veri okunamadı: {key}"));
    }
    Ok(None)
}

fn core_key(key: &str) -> bool {
    matches!(key, PRODUCT | SALE | CARI | HELD | BACKUPS | CATEGORY | STOCK | "koc-business-settings" | "koc-user-settings")
}

fn cashier_trace(key: &str, raw: &str) -> bool {
    match key {
        "koc-last-auto-backup-date" | "koc-son-acilis-gunu" => {
            raw.len() == 10 && raw.bytes().enumerate().all(|(i,b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
        }
        "koc-son-yedek" => raw.parse::<u64>().is_ok(),
        "koc-tauri-gecis-bildirildi" => chrono::DateTime::parse_from_rfc3339(raw).is_ok(),
        _ => false,
    }
}

pub fn authorize(mem: &Kv, ops: &[Op], is_admin: bool) -> Result<(), String> {
    authorize_inner(mem, ops, is_admin, None).ok_or_else(|| ADMIN_REQUIRED.to_string())
}

pub(crate) fn receipt_id(sale: &Value) -> Option<String> {
    id(sale.get("id")?)
}

/// Authorize one newly issued receipt without reading the historical sales array.
/// Receipt uniqueness is enforced by the storage transaction.
pub fn authorize_append_sale(mem: &Kv, sale: &Value, ops: &[Op], is_admin: bool) -> Result<String, String> {
    fn validate(mem: &Kv, sale: &Value, ops: &[Op], is_admin: bool) -> Option<String> {
        let id = receipt_id(sale)?;
        let marker = ops.iter().find(|op| op.key == MARKER)?;
        if marker.val.as_deref() != Some(id.as_str()) { return None; }
        if ops.iter().any(|op| {
            let key = op.key.as_str();
            !matches!(key, PRODUCT | CARI | MARKER) && !RECOVERY.iter().any(|suffix|
                matches!(key.strip_suffix(*suffix), Some(PRODUCT | CARI)))
        }) { return None; }
        // A sale uses the same receipt, stock and cari rules in both roles; admin also allows cart discount.
        authorize_inner(mem, ops, is_admin, Some(sale))?;
        Some(id)
    }
    validate(mem, sale, ops, is_admin).ok_or_else(|| ADMIN_REQUIRED.to_string())
}

fn authorize_inner(mem: &Kv, ops: &[Op], is_admin: bool, append: Option<&Value>) -> Option<()> {
    let role_bypass = is_admin && append.is_none();
    let allow_discount = is_admin || read(mem, STOCK).is_some_and(|s| s["allowCashierDiscount"] == json!(true));
    let mut writes = HashMap::new();
    for op in ops {
        if op.op == "del" && op.val.is_none() && is_admin && core_key(&op.key) {
            if writes.insert(op.key.as_str(), None).is_some() { return None; }
            continue;
        }
        let raw = match (op.op.as_str(), op.val.as_deref()) {
            ("set", Some(raw)) => raw,
            _ => return None,
        };
        if pin_key(&op.key) || writes.insert(op.key.as_str(), Some(raw)).is_some() { return None; }
    }
    let mut records = HashMap::new();
    for (&key, raw) in &writes {
        let Some(raw) = *raw else { continue; };
        if core_key(key) {
            let value = raw_json(Some(raw))?;
            if matches!(key, PRODUCT | SALE | HELD | BACKUPS) && !value.is_array() { return None; }
            if matches!(key, CARI | CATEGORY | STOCK | "koc-business-settings" | "koc-user-settings") && !value.is_object() { return None; }
            if mem.get(key).map(String::as_str) != Some(raw)
                && (role_bypass || !read(mem, key).is_some_and(|before| json_equivalent(&before, &value)))
            {
                records.insert(key, value);
            }
        } else if key == MARKER {
            if raw.is_empty() || raw.len() > 160 || !raw.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                return None;
            }
            if append.is_none() && !writes.keys().any(|candidate| core_key(candidate)) { return None; }
        } else if !cashier_trace(key, raw) {
            let (base, suffix) = RECOVERY.into_iter().find_map(|suffix| key.strip_suffix(suffix).map(|base| (base,suffix)))?;
            if !core_key(base) || base == BACKUPS { return None; }
            let current = writes.get(base).copied().unwrap_or_else(|| mem.get(base).map(String::as_str));
            if suffix == "-emergency-ts" {
                if raw.parse::<u64>().is_err() { return None; }
            } else if !current.is_some_and(|actual| raw_equivalent(actual, raw)) {
                return None;
            }
        }
    }
    if role_bypass { return Some(()); }
    if records.keys().any(|key| !matches!(*key, PRODUCT | SALE | CARI | HELD | BACKUPS)) { return None; }
    let mut receipt = append;
    if let Some(next) = records.get(SALE) {
        let old = stored_array(mem, SALE)?;
        let next = next.as_array()?;
        let (sale, rest) = next.split_first()?;
        let sale_id = receipt_id(sale)?;
        if !same_values(rest, &old) || old.iter().any(|entry| receipt_id(entry).as_ref() == Some(&sale_id)) {
            return None;
        }
        receipt = Some(sale);
    }
    if let Some(sale) = receipt {
        if !valid_receipt(sale, allow_discount) { return None; }
        let old_catalog = stored_array(mem, PRODUCT)?;
        let next_catalog = records.get(PRODUCT).and_then(Value::as_array).unwrap_or(&old_catalog);
        if !valid_stock_delta(mem, &old_catalog, next_catalog, sale) { return None; }
    } else if records.contains_key(PRODUCT) {
        return None;
    }
    if let Some(next) = records.get(CARI) {
        validate_cari(mem, next, receipt)?;
    } else if receipt.is_some_and(|sale| sale["paymentMethod"] == "cari") {
        return None;
    }
    if let Some(next) = records.get(HELD) {
        let old = stored_array(mem, HELD)?;
        let next = next.as_array()?;
        let existing: Vec<_> = next.iter().filter(|item| old.iter().any(|old| json_equivalent(old, item))).collect();
        let old_remaining: Vec<_> = old.iter().filter(|item| next.iter().any(|next| json_equivalent(next, item))).collect();
        if existing.len() != old_remaining.len()
            || !existing.iter().zip(&old_remaining).all(|(a, b)| json_equivalent(a, b))
            || old.len().saturating_sub(existing.len()) > 1 || next.len().saturating_sub(existing.len()) > 1
        {
            return None;
        }
        let mut ids = HashSet::new();
        if !next.iter().all(|item| id(&item["id"]).is_some_and(|id| ids.insert(id)) && item["cart"].is_array()) {
            return None;
        }
    }
    if let Some(next) = records.get(BACKUPS) {
        let old = stored_array(mem, BACKUPS)?;
        let (added, kept) = next.as_array()?.split_first()?;
        if !starts_with_values(&old, kept) { return None; }
        // Snapshot creation can happen on either side of a queued change. Each
        // allowed snapshot represents one whole state, after validating changes above.
        if !backup_matches(added, mem, Some(&records)) && !backup_matches(added, mem, None) { return None; }
    }
    Some(())
}

fn backup_matches(backup: &Value, mem: &Kv, pending: Option<&HashMap<&str, Value>>) -> bool {
    for (field, key) in [("products", PRODUCT), ("sales", SALE), ("heldSales", HELD)] {
        let Some(snapshot) = backup[field].as_array() else { return false; };
        let equivalent = if let Some(record) = pending.and_then(|records| records.get(key)) {
            record.as_array().is_some_and(|items| same_values(items, snapshot))
        } else {
            stored_array(mem, key).is_some_and(|items| same_values(&items, snapshot))
        };
        if !equivalent { return false; }
    }
    if let Some(record) = pending.and_then(|records| records.get(CARI)) {
        return json_equivalent(&backup["cariState"], record);
    }
    match read(mem, CARI) {
        Some(record) => json_equivalent(&backup["cariState"], &record),
        None if !mem.contains_key(CARI) => {
            let account = &backup["cariState"];
            account.is_null() || (new_counter(account) == Some(0) &&
                same_except(&empty_cari(), account, &["lastId"]).is_some())
        }
        None => false,
    }
}

fn stored_array(mem: &Kv, key: &str) -> Option<Vec<Value>> {
    if !mem.contains_key(key) { return Some(Vec::new()); }
    read(mem, key)?.as_array().cloned()
}

fn id(value: &Value) -> Option<String> {
    if let Some(s) = value.as_str().filter(|s| !s.is_empty()) { return Some(s.to_string()); }
    exact_i64(value).map(|number| number.to_string())
}

fn money(value: &Value) -> Option<i64> {
    let n = value.as_f64()? * 100.0;
    (n.is_finite() && (0.0..=9_007_199_254_740_991.0).contains(&n)).then(|| n.round() as i64)
}

fn nonneg(value: &Value) -> Option<i64> {
    exact_i64(value).filter(|&n| n >= 0)
}

fn milli(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    const MAX_MILLI_SOURCE: f64 = 9_007_199_254_740.0;
    if !n.is_finite() || !(-MAX_MILLI_SOURCE..=MAX_MILLI_SOURCE).contains(&n) {
        return None;
    }
    let scaled = n * 1000.0;
    let rounded = scaled.round();
    ((scaled - rounded).abs() <= 1e-6).then(|| rounded as i64)
}

/// Parse legacy or UI catalog stock into thousandths, matching frontend `stockMilli`.
fn stock_milli(value: &Value) -> i64 {
    const MAX_MILLI_SOURCE: f64 = 9_007_199_254_740.0;
    let parsed = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() { None } else { trimmed.replace(',', ".").parse::<f64>().ok() }
        }
        _ => None,
    };
    match parsed {
        Some(n) if n.is_finite() && (-MAX_MILLI_SOURCE..=MAX_MILLI_SOURCE).contains(&n) => {
            (n * 1000.0).round() as i64
        }
        _ => 0,
    }
}

fn line_cents(unit_cents: i64, qty_milli: i64) -> Option<i64> {
    let scaled = i128::from(unit_cents).checked_mul(i128::from(qty_milli))?.checked_add(500)?;
    i64::try_from(scaled / 1000).ok()
}

fn milli_to_json(m: i64) -> Value {
    if m % 1000 == 0 { json!(m / 1000) } else { json!(m as f64 / 1000.0) }
}

fn valid_receipt(sale: &Value, allow_discount: bool) -> bool {
    fn validate(sale: &Value, allow_discount: bool) -> Option<()> {
        receipt_id(sale)?;
        exact_i64(&sale["at"])?;
        sale["d"].as_str()?;
        let items = sale["items"].as_array()?.iter();
        let mut subtotal = 0i64;
        let mut count = 0;
        for item in items {
            item["b"].as_str().filter(|b| !b.is_empty())?;
            let qty_milli = milli(&item["q"]).filter(|&q| q > 0)?;
            let vat = item["k"].as_f64()?;
            if !(0.0..=100.0).contains(&vat) { return None; }
            let line = line_cents(money(&item["p"])?, qty_milli)?;
            if exact_i64(&item["totalCents"])? != line { return None; }
            subtotal = subtotal.checked_add(line)?;
            count += 1;
        }
        if count == 0 { return None; }
        let discount = match sale.get("discountCents") {
            None | Some(Value::Null) => 0,
            Some(value) => nonneg(value)?,
        };
        let method = sale["paymentMethod"].as_str()?;
        if discount > 0 && (!allow_discount || discount >= subtotal || method == "cari") {
            return None;
        }
        let total = subtotal.checked_sub(discount)?;
        if money(&sale["total"])? != total { return None; }
        let paid = money(&sale["paid"])?;
        let change = money(&sale["change"])?;
        let accepted = match method {
            "cash" => paid >= total && change == paid - total && sale["customerId"].is_null(),
            "card" => paid == total && change == 0 && sale["customerId"].is_null(),
            "cari" => discount == 0 && paid == 0 && change == 0 && id(&sale["customerId"]).is_some(),
            _ => false,
        };
        accepted.then_some(())
    }
    validate(sale, allow_discount).is_some()
}

fn valid_stock_delta(mem: &Kv, old: &[Value], new: &[Value], sale: &Value) -> bool {
    if old.len() != new.len() { return false; }
    let settings = read(mem, STOCK).unwrap_or(Value::Null);
    let mut expected = old.to_vec();
    if settings["trackStock"] != json!(false) {
        let mut quantities: HashMap<String, i64> = HashMap::new();
        for item in sale["items"].as_array().unwrap() {
            let Some(barcode) = id(&item["b"]) else { return false; };
            let Some(qty_milli) = milli(&item["q"]).filter(|&q| q > 0) else { return false; };
            let sum = quantities.entry(barcode).or_insert(0);
            let Some(next) = sum.checked_add(qty_milli) else { return false; };
            *sum = next;
        }
        for p in expected.iter_mut().filter(|p| p.is_object()) {
            let Some(barcode) = id(&p["b"]) else { continue; };
            let Some(&qty_milli) = quantities.get(&barcode) else { continue; };
            let stock_milli = stock_milli(&p["s"]);
            if p["stockTracked"] == json!(true) || (p["stockTracked"].is_null() && stock_milli > 0) {
                let Some(remaining_milli) = stock_milli.checked_sub(qty_milli) else { return false; };
                if remaining_milli < 0 && settings["allowNegativeStock"] != json!(true) { return false; }
                p["s"] = milli_to_json(remaining_milli);
                p["stockTracked"] = json!(true);
            }
        }
    }
    same_values(&expected, new)
}

fn same_except(before: &Value, after: &Value, allowed: &[&str]) -> Option<()> {
    let old = before.as_object()?;
    let new = after.as_object()?;
    if old.iter().any(|(k,v)| !allowed.contains(&k.as_str()) && !new.get(k).is_some_and(|other| json_equivalent(v, other))) ||
        new.keys().any(|k| !allowed.contains(&k.as_str()) && !old.contains_key(k)) {
        return None;
    }
    Some(())
}

fn empty_cari() -> Value {
    json!({"schemaVersion":1,"customers":[],"lots":[],"entries":[]})
}

fn validate_cari(mem: &Kv, next: &Value, receipt: Option<&Value>) -> Option<()> {
    let old = read(mem, CARI).or_else(|| (!mem.contains_key(CARI)).then(empty_cari))?;
    same_except(&old,next,&["lastId","customers","lots","entries"])?;
    if new_counter(next)? < new_counter(&old)? { return None; }
    let before_customers = old["customers"].as_array()?;
    let customers = next["customers"].as_array()?;
    let before_lots = old["lots"].as_array()?;
    let lots = next["lots"].as_array()?;
    let before_entries = old["entries"].as_array()?;
    let entries = next["entries"].as_array()?;
    if customers.len() == before_customers.len()+1 && starts_with_values(customers, before_customers) {
        let added = customers.last()?;
        let customer_id = id(&added["id"])?;
        return (receipt.is_none() && same_values(before_lots, lots) && same_values(before_entries, entries) && added["active"] == json!(true)
            && added["name"].as_str().is_some_and(|s| !s.trim().is_empty())
            && !before_customers.iter().any(|c| id(&c["id"]).as_ref() == Some(&customer_id))).then_some(());
    }
    if !same_values(before_customers, customers) || entries.len() != before_entries.len()+1 || lots.len() < before_lots.len() {
        return None;
    }
    let added = entries.last()?;
    let customer_id = &added["customerId"];
    let customer = customers.iter().find(|c| json_equivalent(&c["id"], customer_id))?;
    let kind = added["type"].as_str()?;
    let debit = nonneg(&added["debitCents"])?;
    let credit = nonneg(&added["creditCents"])?;
    let new_lots = &lots[before_lots.len()..];
    if before_entries.iter().any(|line| json_equivalent(&line["id"], &added["id"])) { return None; }
    let previous_balance = before_entries.iter().filter(|line| json_equivalent(&line["customerId"], customer_id)).try_fold(0i64, |sum,line|
        sum.checked_add(exact_i64(&line["debitCents"])?)?.checked_sub(exact_i64(&line["creditCents"])?))?;
    if exact_i64(&added["balanceCents"])? != previous_balance.checked_add(debit)?.checked_sub(credit)? { return None; }
    match kind {
        "payment" if receipt.is_none() && debit == 0 && credit > 0 && new_lots.is_empty() => {
            if customer["active"] == json!(false) && credit > previous_balance { return None; }
        }
        "credit_sale" | "manual_product" if credit == 0 && customer["active"] != json!(false) => {
            let max = customer["riskLimit"].as_f64().unwrap_or(0.0);
            if max > 0.0 && exact_i64(&added["balanceCents"])? > (max * 100.0).round() as i64 { return None; }
            let items = added["details"]["items"].as_array()?;
            if items.is_empty() || new_lots.len() != items.len() { return None; }
            let from_sale = receipt.filter(|s| s["paymentMethod"] == "cari" && json_equivalent(&s["customerId"], customer_id) &&
                id(&s["id"]) == id(&added["referenceId"]) && money(&s["total"]) == Some(debit)).and_then(|s| s["items"].as_array());
            let catalog = stored_array(mem, PRODUCT)?;
            if kind == "credit_sale" && !from_sale.is_some_and(|items_from_sale| items_from_sale.len() == items.len()) { return None; }
            if kind == "manual_product" && (receipt.is_some() || items.len() != 1) { return None; }
            let mut lots_ids: HashSet<_> = before_lots.iter().map(|row| id(&row["id"])).collect();
            let mut total = 0i64;
            for (index,(line,lot)) in items.iter().zip(new_lots).enumerate() {
                let qty_milli = milli(&line["quantity"]).filter(|&q| q > 0)?;
                let unit = nonneg(&line["unitPriceCents"])?;
                let lc = line_cents(unit, qty_milli)?;
                if let Some(source) = from_sale {
                    if line["barcode"] != source[index]["b"] || money(&source[index]["p"]) != Some(unit) || milli(&source[index]["q"]) != Some(qty_milli) { return None; }
                } else if qty_milli != 1000 || !catalog.iter().any(|p| p["b"] == line["barcode"] && money(&p["p"]) == Some(unit)) {
                    return None;
                }
                if !lots_ids.insert(Some(id(&lot["id"])?)) || !json_equivalent(&lot["id"], &line["lotId"]) || !json_equivalent(&lot["customerId"], customer_id) ||
                    id(&lot["saleId"]) != id(&added["referenceId"]) || lot["barcode"] != line["barcode"] ||
                    milli(&lot["originalQuantity"])? != qty_milli || exact_i64(&lot["highestAppliedUnitPriceCents"])? != unit ||
                    exact_i64(&lot["originalUnitPriceCents"])? != unit || nonneg(&line["lineCents"])? != lc ||
                    nonneg(&lot["outstandingCents"])? > lc { return None; }
                total = total.checked_add(lc)?;
            }
            if total != debit { return None; }
        }
        _ => return None,
    }
    // Avans mahsupları aynı müşterinin mevcut tahsilat detaylarını ve açık kalemini azaltabilir.
    // Deftere yazılmış tutar ve diğer müşterilerin tüm kayıtları sabit kalır.
    let mut allocated = 0i64;
    for (before,after) in before_entries.iter().zip(entries) {
        if json_equivalent(before, after) { continue; }
        if !json_equivalent(&before["customerId"], customer_id) || before["type"] != "payment" { return None; }
        same_except(before, after, &["details"])?;
        same_except(&before["details"], &after["details"], &["unallocatedCreditCents","allocations"])?;
        let prev = nonneg(&before["details"]["unallocatedCreditCents"])?;
        let remaining = nonneg(&after["details"]["unallocatedCreditCents"])?;
        if remaining > prev { return None; }
        let prior = before["details"]["allocations"].as_array()?;
        let next = after["details"]["allocations"].as_array()?;
        if !starts_with_values(next, prior) { return None; }
        let append_total = next[prior.len()..].iter().try_fold(0i64, |sum,allocation| sum.checked_add(nonneg(&allocation["appliedCents"])?))?;
        if append_total != prev-remaining { return None; }
        allocated = allocated.checked_add(append_total)?;
    }
    let mut lot_decrease = 0i64;
    for (before,after) in before_lots.iter().zip(lots) {
        if json_equivalent(before, after) { continue; }
        if !json_equivalent(&before["customerId"], customer_id) || !before["closedAt"].is_null() { return None; }
        same_except(before,after,&["outstandingCents","closedAt"])?;
        let remaining = nonneg(&after["outstandingCents"])?;
        let prior = nonneg(&before["outstandingCents"])?;
        if remaining > prior || after["closedAt"].is_null() != (remaining > 0) { return None; }
        lot_decrease = lot_decrease.checked_add(prior-remaining)?;
    }
    if kind == "payment" {
        let unapplied = nonneg(&added["details"]["unallocatedCreditCents"])?;
        let applied = added["details"]["allocations"].as_array()?.iter()
            .try_fold(0i64, |sum,allocation| sum.checked_add(nonneg(&allocation["appliedCents"])?))?;
        if credit.checked_sub(unapplied)? != applied { return None; }
        allocated = allocated.checked_add(applied)?;
    } else {
        let remaining = new_lots.iter().try_fold(0i64, |sum,lot| sum.checked_add(nonneg(&lot["outstandingCents"])?))?;
        lot_decrease = lot_decrease.checked_add(debit.checked_sub(remaining)?)?;
    }
    (lot_decrease == allocated).then_some(())
}

fn new_counter(cari: &Value) -> Option<i64> {
    if cari["lastId"].is_null() { Some(0) } else { nonneg(&cari["lastId"]) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value_op(key: &str, value: Value) -> Op { set(key,value.to_string()) }
    fn apply(mem: &mut Kv, ops: Vec<Op>) {
        for op in ops {
            if let Some(raw) = op.val { mem.insert(op.key,raw); }
            else { mem.remove(&op.key); }
        }
    }

    fn cash_receipt(unit: i64) -> Value {
        json!({"id":"sentetik-1","at":1234,"d":"27.11.2026","total":unit,"paid":unit,
            "change":0,"paymentMethod":"cash","customerId":null,"items":[
                {"b":"830001","n":"Örnek ürün","p":unit,"q":1,"totalCents":unit*100,"k":20}]})
    }

    #[test]
    fn integral_numeric_equivalence_preserves_real_changes_and_large_ids() {
        assert!(json_equivalent(&json!([{"p":60.0,"items":[12.25,-2.0,0.0]}]),
            &json!([{"p":60,"items":[12.25,-2,0]}])));
        assert!(!json_equivalent(&json!({"p":60.01}), &json!({"p":60})));
        assert!(!json_equivalent(&json!({"items":[60,61]}), &json!({"items":[61,60]})));
        assert!(!json_equivalent(&json!(9_007_199_254_740_992u64), &json!(9_007_199_254_740_993u64)));
        assert!(!json_equivalent(&json!(9_007_199_254_740_992.0), &json!(9_007_199_254_740_993u64)));
        assert!(!json_equivalent(&json!(9_007_199_254_740_992.0), &json!(9_007_199_254_740_992u64)));
    }

    #[test]
    fn clean_catalog_allows_daily_backup_and_sale_with_legacy_integral_floats() {
        let mut mem = Kv::new();
        let html = r#"const ULKER_URUNLER =[
{"b":"830001","n":"Örnek ürün","p":60.0,"c":"İçecek","s":10.0,"stockTracked":true,"k":20.0}
];"#;
        let startup = startup_migrations(&mem, html, 123).unwrap();
        apply(&mut mem, startup);
        assert!(mem[PRODUCT].contains("\"p\":60.0"));
        let mut frontend_product = read(&mem, PRODUCT).unwrap()[0].clone();
        frontend_product["p"] = json!(60);
        frontend_product["s"] = json!(10);
        frontend_product["k"] = json!(20);
        let daily = value_op(BACKUPS, json!([{"products":[frontend_product],"sales":[],"heldSales":[]}]));
        assert!(authorize(&mem, &[daily], false).is_ok());
        // A shadow write can be queued separately from its primary value.
        let shadow = value_op("koc-prods-shadow", json!([frontend_product]));
        assert!(authorize(&mem, &[shadow], false).is_ok());
        let historical = json!({"id":99,"total":60,"items":[{"p":60,"q":1}]});
        mem.insert(SALE.into(), r#"[{"id":99.0,"total":60.0,"items":[{"p":60.0,"q":1.0}]}]"#.into());
        let sales = json!([cash_receipt(60),historical]);
        frontend_product["s"] = json!(9);
        let ops = [value_op(SALE, sales.clone()), value_op(PRODUCT, json!([frontend_product]))];
        assert!(authorize(&mem, &ops, false).is_ok());
        frontend_product["p"] = json!(60.01);
        let price_change = [value_op(SALE, sales), value_op(PRODUCT, json!([frontend_product]))];
        assert!(authorize(&mem, &price_change, false).is_err());
    }

    #[test]
    fn queued_backup_matches_one_coherent_state_without_bypassing_held_rules() {
        let mut mem = Kv::new();
        mem.insert(HELD.into(), r#"[{"id":"held-old","cart":[{"p":60.0}]}]"#.into());
        let before_held = json!([{"id":"held-old","cart":[{"p":60}]}]);
        let after_held = json!([{"id":"held-old","cart":[{"p":60}]},{"id":"held-new","cart":[]}]);
        let previous_backup = json!({"products":[],"sales":[],"heldSales":before_held,"detail":60.0});
        apply(&mut mem, vec![value_op(BACKUPS, json!([previous_backup]))]);
        let mut kept = previous_backup.clone();
        kept["detail"] = json!(60);
        let sales = json!([cash_receipt(60)]);
        let before = json!({"products":[],"sales":[],"heldSales":before_held});
        let after = json!({"products":[],"sales":sales,"heldSales":after_held});
        let mixed = json!({"products":[],"sales":[],"heldSales":after_held});
        let changes = |snapshot| [value_op(SALE,sales.clone()), value_op(HELD,after_held.clone()),
            value_op(BACKUPS,json!([snapshot,kept]))];
        assert!(authorize(&mem, &changes(before), false).is_ok());
        assert!(authorize(&mem, &changes(after), false).is_ok());
        assert!(authorize(&mem, &changes(mixed), false).is_err());
        let invalid_held = json!([{"id":"held-new","cart":[]},{"id":"held-new","cart":[]}]);
        let invalid_snapshot = json!({"products":[],"sales":[],"heldSales":invalid_held});
        let invalid = [value_op(HELD,invalid_held), value_op(BACKUPS,json!([invalid_snapshot,kept]))];
        assert!(authorize(&mem, &invalid, false).is_err());
    }

    #[test]
    fn queued_backup_cannot_mix_a_new_cari_with_an_old_held_state() {
        let mem = Kv::new();
        let mut after_cari = empty_cari();
        after_cari["customers"] = json!([{"id":"new-cari","name":"Örnek cari","active":true}]);
        let held = json!([{"id":"held-new","cart":[]}]);
        let mixed = json!({"products":[],"sales":[],"heldSales":[],"cariState":after_cari});
        let post = json!({"products":[],"sales":[],"heldSales":held,"cariState":after_cari});
        let changes = |snapshot| [value_op(HELD, held.clone()), value_op(CARI, after_cari.clone()),
            value_op(BACKUPS, json!([snapshot]))];
        assert!(authorize(&mem, &changes(post), false).is_ok());
        assert!(authorize(&mem, &changes(mixed), false).is_err());
    }

    #[test]
    fn cashier_receipt_and_stock_are_validated_as_one_change() {
        let product = json!({"b":"830001","n":"Örnek ürün","p":12.8,"c":"İçecek","s":10,"stockTracked":true,"k":20});
        let mut mem = Kv::new();
        apply(&mut mem,vec![value_op(PRODUCT,json!([product])),value_op(SALE,json!([]))]);
        let item = json!({"b":"830001","n":"Örnek ürün","p":12.8,"q":3,"totalCents":3840,"k":20});
        let sale = json!({"id":"sentetik-1","at":1234,"d":"27.11.2026","total":38.4,"paid":38.4,
            "change":0,"paymentMethod":"cash","customerId":null,"items":[item]});
        let mut remaining = product.clone();
        remaining["s"] = json!(7);
        let ops = vec![value_op(SALE,json!([sale])),value_op(PRODUCT,json!([remaining])),
            set(MARKER,"sentetik-1")];
        assert!(authorize(&mem,&ops,false).is_ok());
        let mut priced = product;
        priced["p"] = json!(3.0);
        let changes = [value_op(PRODUCT,json!([priced]))];
        assert!(authorize(&mem,&changes,false).is_err());
        assert!(authorize(&mem,&changes,true).is_ok());
        assert!(authorize(&mem,&[value_op(STOCK,json!({"trackStock":false}))],false).is_err());
    }

    #[test]
    fn append_checks_stock_without_reading_history() {
        let original = json!({"b":"830001","n":"Örnek ürün","p":60.0,"s":10,"stockTracked":true});
        let mut mem = Kv::new();
        apply(&mut mem, vec![value_op(PRODUCT, json!([original])), set(SALE,"unused historical projection")]);
        let receipt = cash_receipt(60);
        let remaining = json!([{"b":"830001","n":"Örnek ürün","p":60,"s":9,"stockTracked":true}]);
        let changes = [value_op(PRODUCT, remaining.clone()), value_op("koc-prods-shadow", remaining.clone()),
            value_op("koc-prods-emergency", remaining.clone()), set("koc-prods-emergency-ts","1"), set(MARKER,"sentetik-1")];
        assert_eq!(authorize_append_sale(&mem, &receipt, &changes, false).unwrap(), "sentetik-1");
        let wrong_stock = [set(MARKER,"sentetik-1")];
        assert!(authorize_append_sale(&mem, &receipt, &wrong_stock, true).is_err());
        let stale_recovery = [value_op(PRODUCT, remaining), value_op("koc-prods-shadow", json!([])),
            set(MARKER,"sentetik-1")];
        assert!(authorize_append_sale(&mem, &receipt, &stale_recovery, false).is_err());
        let mut wrong_total = receipt;
        wrong_total["total"] = json!(59);
        assert!(authorize_append_sale(&mem, &wrong_total, &changes, true).is_err());
    }

    #[test]
    fn append_marker_is_tied_to_receipt_and_other_roots_are_rejected() {
        let mem = Kv::new();
        let receipt = cash_receipt(60);
        let marker = || set(MARKER,"sentetik-1");
        assert!(authorize_append_sale(&mem, &receipt, &[marker()], false).is_ok());
        assert!(authorize_append_sale(&mem, &receipt, &[], false).is_err());
        assert!(authorize_append_sale(&mem, &receipt, &[set(MARKER,"other-id")], false).is_err());
        assert!(authorize_append_sale(&mem, &receipt, &[marker(),marker()], false).is_err());
        assert!(authorize_append_sale(&mem, &receipt, &[remove(MARKER.into())], false).is_err());
        for key in [SALE, "koc-sales-shadow", "koc-sales-emergency", "koc-sales-emergency-ts", HELD, BACKUPS, STOCK] {
            let ops = [marker(), set(key,"[]")];
            assert!(authorize_append_sale(&mem, &receipt, &ops, true).is_err(), "{key}");
        }
        assert_eq!(receipt_id(&json!({"id":60.0})), receipt_id(&json!({"id":"60"})));
        assert_ne!(receipt_id(&json!({"id":9_007_199_254_740_992.0})), receipt_id(&json!({"id":"9007199254740992"})));
    }

    #[test]
    fn cashier_can_post_veresiye_with_exactly_one_matching_cari_entry() {
        let customer = json!({"id":"customer-1","name":"Örnek cari","active":true,"riskLimit":0});
        let old_state = json!({"schemaVersion":1,"lastId":1,"customers":[customer],"entries":[],"lots":[]});
        let mut mem = Kv::new();
        apply(&mut mem,vec![value_op(PRODUCT,json!([])),value_op(SALE,json!([])),value_op(CARI,old_state)]);
        let sale = json!({"id":"sentetik-2","at":1000,"d":"27.11.2026","total":10,"paid":0,"change":0,
            "customerId":"customer-1","paymentMethod":"cari","items":[{"b":"830001","n":"Örnek ürün","p":10,"q":1,"totalCents":1000,"k":20}]});
        let entry = json!({"id":"entry-3","referenceId":"sentetik-2","type":"credit_sale","at":1000,"customerId":"customer-1",
            "debitCents":1000,"creditCents":0,"balanceCents":1000,"details":{"items":[{"lotId":"lot-2","barcode":"830001",
                "quantity":1,"unitPriceCents":1000,"lineCents":1000}]}});
        let lot = json!({"id":"lot-2","saleId":"sentetik-2","customerId":"customer-1","barcode":"830001","originalQuantity":1,
            "originalUnitPriceCents":1000,"highestAppliedUnitPriceCents":1000,"outstandingCents":1000,"closedAt":null});
        let post = json!({"schemaVersion":1,"lastId":3,"customers":[customer],"entries":[entry],"lots":[lot]});
        assert!(authorize(&mem,&[value_op(SALE,json!([sale])),value_op(CARI,post.clone())],false).is_ok());
        let append = [set(MARKER,"sentetik-2"), value_op(CARI,post.clone())];
        assert_eq!(authorize_append_sale(&mem, &sale, &append, false).unwrap(), "sentetik-2");
        assert!(authorize_append_sale(&mem, &sale, &[set(MARKER,"sentetik-2")], true).is_err());
        let mut unrelated_cari = post.clone();
        unrelated_cari["entries"][0]["referenceId"] = json!("other-id");
        let unrelated = [set(MARKER,"sentetik-2"), value_op(CARI,unrelated_cari)];
        assert!(authorize_append_sale(&mem, &sale, &unrelated, true).is_err());
        let payment = json!({"id":"entry-5","referenceId":"payment-4","type":"payment","at":1100,"customerId":"customer-1",
            "debitCents":0,"creditCents":200,"balanceCents":800,"details":{"unallocatedCreditCents":0,
                "allocations":[{"lotId":"lot-2","appliedCents":200}]}});
        let mut paid = post.clone();
        paid["lastId"] = json!(5);
        paid["entries"].as_array_mut().unwrap().push(payment);
        paid["lots"][0]["outstandingCents"] = json!(800);
        let mut previous = post;
        previous["customers"][0]["riskLimit"] = json!(0.0);
        previous["entries"][0]["debitCents"] = json!(1000.0);
        previous["lots"][0]["outstandingCents"] = json!(1000.0);
        apply(&mut mem,vec![value_op(CARI,previous)]);
        assert!(authorize(&mem,&[value_op(CARI,paid)],false).is_ok());
    }

    #[test]
    fn startup_normalizes_legacy_data_once_and_retains_previous_catalog() {
        let product = json!({"b":" 830001 ", "n":"Örnek ürün", "p":12.8,"c":"Tütün","s":10,"k":20});
        let mut mem = Kv::new();
        apply(&mut mem,vec![value_op(PRODUCT,json!([product])),value_op("koc-sales-shadow",json!([{"id":12}]))]);
        let ops = startup_migrations(&mem,"",123).unwrap();
        apply(&mut mem,ops);
        let products = read(&mem,PRODUCT).unwrap();
        assert_eq!(products[0]["b"],"830001");
        assert_eq!(products[0]["k"],0);
        assert_eq!(products[0]["s"],10);
        assert_eq!(read(&mem,SALE).unwrap()[0]["id"],12);
        assert_eq!(read(&mem,BACKUPS).unwrap()[0]["products"][0],product);
        assert!(startup_migrations(&mem,"",234).unwrap().is_empty());
    }

    #[test]
    fn native_pin_keeps_old_identity_and_rate_limits() {
        let mut mem = Kv::new();
        apply(&mut mem,vec![set(PIN,"0944"), set("koc-admin-pin-shadow","0944")]);
        let mut session = AdminSession::default();
        let legacy = session.check(&mem,"0944").unwrap().unwrap();
        apply(&mut mem,legacy.migration);
        assert!(mem[PIN].starts_with("pbkdf2:"));
        assert!(!mem.contains_key("koc-admin-pin-shadow"));
        assert!(session.check(&mem,"0944").unwrap().is_some());
        session.open();
        assert!(session.authenticated());
        session.lock();
        for _ in 0..3 { assert!(session.check(&mem,"0000").unwrap().is_none()); }
        assert!(session.status(false).retry_ms > 0);
        assert!(session.check(&mem,"0944").unwrap().is_none());
    }

    #[test]
    fn fractional_measured_sales_and_authorized_discounts_are_validated() {
        let product = json!({"b":"2001000000015","n":"Açık Vida","p":200,"u":"Kilogram","s":10,"stockTracked":true,"k":20});
        let customer = json!({"id":"customer-1","name":"Örnek nalbur","active":true,"riskLimit":0});
        let mut mem = Kv::new();
        apply(&mut mem, vec![
            value_op(PRODUCT, json!([product])),
            value_op(SALE, json!([])),
            value_op(CARI, json!({"schemaVersion":1,"lastId":1,"customers":[customer],"entries":[],"lots":[]})),
            value_op(STOCK, json!({"trackStock":true,"allowNegativeStock":false,"allowCashierDiscount":false}))
        ]);

        let cash_sale = json!({"id":"frac-1","at":1000,"d":"28.11.2026","total":70.0,"paid":100.0,"change":30.0,
            "paymentMethod":"cash","customerId":null,"items":[
                {"b":"2001000000015","n":"Açık Vida","p":200,"q":0.35,"u":"Kilogram","totalCents":7000,"k":20}]});
        let after_cash_stock = json!([{"b":"2001000000015","n":"Açık Vida","p":200,"u":"Kilogram","s":9.65,"stockTracked":true,"k":20}]);
        let append_cash = [value_op(PRODUCT, after_cash_stock.clone()), set(MARKER, "frac-1")];
        assert_eq!(authorize_append_sale(&mem, &cash_sale, &append_cash, false).unwrap(), "frac-1");

        // Sepet iskontosu kilitliyken kasiyer için reddedilir, yönetici veya ayarla izinliyken kabul edilir.
        let disc_sale = json!({"id":"frac-disc","at":1005,"d":"28.11.2026","total":65.0,"paid":65.0,"change":0,
            "discountCents":500,"paymentMethod":"cash","customerId":null,"items":[
                {"b":"2001000000015","n":"Açık Vida","p":200,"q":0.35,"u":"Kilogram","totalCents":7000,"k":20}]});
        let append_disc = [value_op(PRODUCT, after_cash_stock), set(MARKER, "frac-disc")];
        assert!(authorize_append_sale(&mem, &disc_sale, &append_disc, false).is_err());
        assert_eq!(authorize_append_sale(&mem, &disc_sale, &append_disc, true).unwrap(), "frac-disc");

        apply(&mut mem, vec![value_op(STOCK, json!({"trackStock":true,"allowNegativeStock":false,"allowCashierDiscount":true}))]);
        assert_eq!(authorize_append_sale(&mem, &disc_sale, &append_disc, false).unwrap(), "frac-disc");

        // Ondalıklı veresiye satış + cari lot
        let cari_sale = json!({"id":"frac-cari","at":1010,"d":"28.11.2026","total":70.0,"paid":0,"change":0,
            "paymentMethod":"cari","customerId":"customer-1","items":[
                {"b":"2001000000015","n":"Açık Vida","p":200,"q":0.35,"u":"Kilogram","totalCents":7000,"k":20}]});
        let entry = json!({"id":"entry-3","referenceId":"frac-cari","type":"credit_sale","at":1010,"customerId":"customer-1",
            "debitCents":7000,"creditCents":0,"balanceCents":7000,"details":{"items":[{"lotId":"lot-2","barcode":"2001000000015",
                "quantity":0.35,"unitPriceCents":20000,"lineCents":7000}]}});
        let lot = json!({"id":"lot-2","saleId":"frac-cari","customerId":"customer-1","barcode":"2001000000015","originalQuantity":0.35,
            "originalUnitPriceCents":20000,"highestAppliedUnitPriceCents":20000,"outstandingCents":7000,"closedAt":null});
        let next_cari = json!({"schemaVersion":1,"lastId":3,"customers":[customer],"entries":[entry],"lots":[lot]});
        let append_cari = [value_op(PRODUCT, json!([{"b":"2001000000015","n":"Açık Vida","p":200,"u":"Kilogram","s":9.65,"stockTracked":true,"k":20}])),
            value_op(CARI, next_cari), set(MARKER, "frac-cari")];
        assert_eq!(authorize_append_sale(&mem, &cari_sale, &append_cari, false).unwrap(), "frac-cari");
    }

    #[test]
    fn legacy_catalog_stock_strings_and_floats_do_not_block_cashier_sale() {
        let catalog = json!([
            {"b":"86912488","n":"UZUN PARLAMENT","p":115,"c":"Sigara","k":0,"s":""},
            {"b":"LEGACY-STR","n":"Eski String Stoklu","p":25,"c":"Atıştırmalık","k":10,"s":"15"},
            {"b":"LEGACY-COMMA","n":"Ondalık String","p":100,"u":"Kilogram","k":20,"s":"2,5","stockTracked":true},
            {"b":"LEGACY-STR-ZERO","n":"Eski Sıfır String","p":15,"c":"Atıştırmalık","k":10,"s":"0"},
            {"b":"LEGACY-TEXT","n":"Bozuk Stok Metni","p":10,"c":"Atıştırmalık","k":10,"s":"abc"},
            {"b":"LEGACY-NOISE","n":"Float Gürültülü","p":10,"c":"Atıştırmalık","k":10,"s":1.3333333},
            {"b":"LEGACY-NULL","n":"Stoksuz","p":10,"c":"Atıştırmalık","k":10,"s":null}
        ]);
        let mut mem = Kv::new();
        apply(&mut mem, vec![
            value_op(PRODUCT, catalog.clone()),
            value_op(SALE, json!([]))
        ]);

        // 1. Satışta olmayan ürünlerde s="", s="abc", s=1.3333333 olsa bile kasiyer satışı geçmeli.
        let parl_sale = json!({"id":"leg-1","at":1000,"d":"28.11.2026","total":115,"paid":115,"change":0,
            "paymentMethod":"cash","customerId":null,"items":[
                {"b":"86912488","n":"UZUN PARLAMENT","p":115,"q":1,"u":"Adet","totalCents":11500,"k":0}]});
        let ops_append = [value_op(PRODUCT, catalog.clone()), set(MARKER, "leg-1")];
        assert_eq!(authorize_append_sale(&mem, &parl_sale, &ops_append, false).unwrap(), "leg-1");
        let ops_kv = [value_op(SALE, json!([parl_sale])), value_op(PRODUCT, catalog.clone())];
        assert!(authorize(&mem, &ops_kv, false).is_ok());

        // 2. Satılan üründe eski string stok ("15" ve "2,5") ve untracked ("0") doğru güncellenmeli.
        let mixed_sale = json!({"id":"leg-2","at":1010,"d":"28.11.2026","total":105,"paid":105,"change":0,
            "paymentMethod":"cash","customerId":null,"items":[
                {"b":"LEGACY-STR","n":"Eski String Stoklu","p":25,"q":2,"u":"Adet","totalCents":5000,"k":10},
                {"b":"LEGACY-COMMA","n":"Ondalık String","p":100,"q":0.4,"u":"Kilogram","totalCents":4000,"k":20},
                {"b":"LEGACY-STR-ZERO","n":"Eski Sıfır String","p":15,"q":1,"u":"Adet","totalCents":1500,"k":10}]});
        let updated_catalog = json!([
            {"b":"86912488","n":"UZUN PARLAMENT","p":115,"c":"Sigara","k":0,"s":""},
            {"b":"LEGACY-STR","n":"Eski String Stoklu","p":25,"c":"Atıştırmalık","k":10,"s":13,"stockTracked":true},
            {"b":"LEGACY-COMMA","n":"Ondalık String","p":100,"u":"Kilogram","k":20,"s":2.1,"stockTracked":true},
            {"b":"LEGACY-STR-ZERO","n":"Eski Sıfır String","p":15,"c":"Atıştırmalık","k":10,"s":"0"},
            {"b":"LEGACY-TEXT","n":"Bozuk Stok Metni","p":10,"c":"Atıştırmalık","k":10,"s":"abc"},
            {"b":"LEGACY-NOISE","n":"Float Gürültülü","p":10,"c":"Atıştırmalık","k":10,"s":1.3333333},
            {"b":"LEGACY-NULL","n":"Stoksuz","p":10,"c":"Atıştırmalık","k":10,"s":null}
        ]);
        let ops_mixed = [value_op(PRODUCT, updated_catalog), set(MARKER, "leg-2")];
        assert_eq!(authorize_append_sale(&mem, &mixed_sale, &ops_mixed, false).unwrap(), "leg-2");
    }
}
