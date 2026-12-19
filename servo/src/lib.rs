#[allow(warnings)]
mod bindings;
use bindings::{
    EventData, Guest,
    servo::dom::{
        document::{self, Element},
        fetch,
    },
};
use serde_json::Value;
use std::cell::Cell;

thread_local! { static PENDING:Cell<Option<u32>>=const { Cell::new(None) }; }
fn el(id: &str) -> Element {
    document::get_element_by_id(id).unwrap()
}
fn line(class: &str, text: &str) {
    let p = document::create_element("p").unwrap();
    p.set_attribute("class", class);
    p.set_text_content(text);
    el("thread").append_child(&p);
    p.scroll_into_view();
}
fn busy(active: bool) {
    for id in ["send", "budget", "color"] {
        if active {
            el(id).set_attribute("disabled", "");
        } else {
            el(id).remove_attribute("disabled");
        }
    }
    el("send").set_text_content(if active { "Running…" } else { "Send" });
}
fn request(route: &str, body: Option<&[u8]>) -> u32 {
    fetch::fetch(
        &format!("{}{route}", document::get_url()),
        if body.is_some() { "POST" } else { "GET" },
        &[
            ("X-Servo-DSH".into(), "1".into()),
            ("Content-Type".into(), "text/plain".into()),
        ],
        body,
    )
}

fn show(body: &[u8]) -> Option<bool> {
    let batch: Value = serde_json::from_slice(body).ok()?;
    for e in batch["events"].as_array()? {
        match e["type"].as_str()? {
            "session" => el("session")
                .set_text_content(&e["id"].as_str()?.chars().take(16).collect::<String>()),
            "tool" => line(
                "tool",
                &format!(
                    "{}  {}",
                    e["name"].as_str()?,
                    e["file"].as_str().unwrap_or("")
                ),
            ),
            "result" => line("result", e["status"].as_str()?),
            "answer" => line("answer", e["text"].as_str()?),
            "error" => line("error", e["text"].as_str()?),
            _ => {}
        }
    }
    if batch["done"].as_bool()? {
        return Some(true);
    }
    let turn = batch["id"].as_str()?;
    let cursor = batch["cursor"].as_u64()?;
    let stop = el("stop");
    stop.set_attribute("data-turn", turn);
    stop.remove_attribute("hidden");
    PENDING.set(Some(request(&format!("events/{turn}/{cursor}"), None)));
    Some(false)
}

struct Component;
impl Guest for Component {
    fn run() {
        for id in ["send", "budget", "color", "stop"] {
            el(id).add_event_listener("click", id);
        }
        el("prompt").add_event_listener("keydown", "prompt");
        el("prompt").focus();
    }
    fn on_event(event: EventData) {
        if event.handler_id == "stop" {
            if let Some(id) = el("stop").get_attribute("data-turn") {
                request(&format!("stop/{id}"), Some(b""));
                el("stop").set_attribute("disabled", "");
            }
            return;
        }
        if PENDING.get().is_some() {
            return;
        }
        let query = match event.handler_id.as_str() {
            "budget" => "Read brief.md. How much of our launch budget is left?".to_owned(),
            "color" => "Read brief.md. Which color did we pick for launch?".to_owned(),
            "send" => el("prompt").get_property("value"),
            "prompt" if event.key == "Enter" => event.value,
            _ => return,
        };
        let query = query.trim();
        if query.is_empty() {
            return;
        }
        line("user", query);
        el("prompt").set_property("value", "");
        busy(true);
        PENDING.set(Some(request("turn", Some(query.as_bytes()))));
    }
    fn on_fetch(id: u32, ok: bool, _: u16, body: Vec<u8>, _: Option<String>) {
        if PENDING.get() != Some(id) {
            return;
        }
        match ok.then(|| show(&body)).flatten() {
            Some(false) => return,
            None => line("error", "Connection lost or DSH is busy. Try again."),
            Some(true) => {}
        }
        PENDING.set(None);
        el("stop").set_attribute("hidden", "");
        el("stop").remove_attribute("disabled");
        el("stop").remove_attribute("data-turn");
        busy(false);
        el("prompt").focus();
    }
}
bindings::export!(Component with_types_in bindings);
