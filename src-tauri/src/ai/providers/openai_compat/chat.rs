//! Text chat transport. Never replay an ambiguously delivered generation request.
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};

use crate::ai::error::AIError;

#[cfg(test)]
mod tests;

const TIMEOUT_SECONDS: u64 = 900;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;

pub(super) async fn complete(
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &[(String, Value)],
) -> Result<String, AIError> {
    complete_with_progress(base_url, api_key, model, messages, |_, _| {}, || false).await
}

/// 与 `complete` 相同，但会在流式正文增长时节流回报（已生成字符数, 已等待毫秒数），
/// 并在 `is_cancelled` 返回 true 时中止等待、丢弃连接。
pub(super) async fn complete_with_progress<F, C>(
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &[(String, Value)],
    on_progress: F,
    is_cancelled: C,
) -> Result<String, AIError>
where
    F: FnMut(usize, u64),
    C: FnMut() -> bool,
{
    // Keep system/environment proxies. Non-streaming gateways can remain silent
    // during reasoning, so use a bounded total timeout rather than a read timeout.
    let client = reqwest::Client::builder()
        .http1_only()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(TIMEOUT_SECONDS))
        .build()?;
    complete_with_client_progress(&client, base_url, api_key, model, messages, on_progress, is_cancelled).await
}

#[cfg(test)]
async fn complete_with_client(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &[(String, Value)],
) -> Result<String, AIError> {
    complete_with_client_progress(client, base_url, api_key, model, messages, |_, _| {}, || false).await
}

async fn complete_with_client_progress<F, C>(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    model: &str,
    messages: &[(String, Value)],
    mut on_progress: F,
    mut is_cancelled: C,
) -> Result<String, AIError>
where
    F: FnMut(usize, u64),
    C: FnMut() -> bool,
{
    if is_cancelled() {
        return Err(AIError::TaskFailed("文本请求已取消".into()));
    }
    let base = base_url.trim().trim_end_matches('/').trim_end_matches("/v1").trim_end_matches('/');
    let endpoint = format!("{base}/v1/chat/completions");
    let messages: Vec<Value> = messages.iter()
        .map(|(role, content)| json!({ "role": role, "content": content })).collect();
    let mut body = json!({ "model": model, "messages": messages, "temperature": 0.4, "stream": true });
    for attempt in 0..2 {
        let started = Instant::now();
        let request = client.post(&endpoint).bearer_auth(api_key)
            .header("Accept-Encoding", "identity").json(&body);
        let response = tokio::select! {
            biased;
            _ = wait_until_cancelled(&mut is_cancelled) => {
                return Err(AIError::TaskFailed("文本请求已取消".into()));
            }
            result = request.send() => result.map_err(|error| AIError::NetworkMessage(format!(
                "文本请求未完成（已等待 {} 秒，总上限 {} 秒）：{}。未自动重发；是否受理或计费需向平台核对。",
                started.elapsed().as_secs(), TIMEOUT_SECONDS, transport_cause(&error)
            )))?,
        };
        let status = response.status();
        let result = read_response(response, started, &mut on_progress, &mut is_cancelled).await;
        if is_cancelled() {
            return Err(AIError::TaskFailed("文本请求已取消".into()));
        }
        // Only a definite parameter rejection permits the compatibility fallback.
        // Timeouts, truncated bodies and HTTP 5xx must never replay a request.
        if attempt == 0 && matches!(status.as_u16(), 400 | 422) {
            if let Err(AIError::TaskFailed(message)) = &result {
                if stream_unsupported(message) {
                    body.as_object_mut().unwrap().remove("stream");
                    continue;
                }
            }
        }
        return result;
    }
    unreachable!()
}

fn stream_unsupported(message: &str) -> bool {
    let lower = message.split("；HTTP").next().unwrap_or(message).to_ascii_lowercase();
    lower.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| matches!(word, "stream" | "streaming"))
        && ["unsupported", "not supported", "unknown parameter", "unrecognized", "不支持"]
        .iter().any(|term| lower.contains(term))
}

fn transport_cause(error: &reqwest::Error) -> String {
    let mut causes = vec![if error.is_timeout() { "等待超时".to_string() } else { error.to_string() }];
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !causes.contains(&text) { causes.push(text); }
        source = cause.source();
    }
    causes.join(" | ")
}

async fn wait_until_cancelled<C>(is_cancelled: &mut C)
where
    C: FnMut() -> bool,
{
    loop {
        if is_cancelled() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

async fn read_response<F, C>(
    response: reqwest::Response,
    started: Instant,
    on_progress: &mut F,
    is_cancelled: &mut C,
) -> Result<String, AIError>
where
    F: FnMut(usize, u64),
    C: FnMut() -> bool,
{
    let status = response.status();
    let header = |key| response.headers().get(key).and_then(|v| v.to_str().ok()).unwrap_or("-").to_owned();
    let request_id = header("x-request-id");
    let content_type = header("content-type");
    let mut parser = ChatBody::default();
    let mut stream = response.bytes_stream();
    let mut received = 0;
    let mut interruption = None;
    let mut reported_chars = 0usize;
    let mut last_emit: Option<Instant> = None;
    loop {
        let next_chunk = tokio::select! {
            biased;
            _ = wait_until_cancelled(is_cancelled) => {
                return Err(AIError::TaskFailed("文本请求已取消".into()));
            }
            chunk = stream.next() => chunk,
        };
        let Some(chunk) = next_chunk else { break; };
        let bytes = match chunk {
            Ok(bytes) => bytes,
            Err(error) => { interruption = Some(transport_cause(&error)); break; }
        };
        received += bytes.len();
        if received > MAX_RESPONSE_BYTES {
            interruption = Some("文本响应超过 32 MiB 上限".into());
            break;
        }
        if let Err(message) = parser.push(&bytes) {
            return Err(chat_error(message, status, &request_id, &content_type, received, started));
        }
        if parser.char_count > reported_chars && last_emit.map_or(true, |at| at.elapsed() >= Duration::from_millis(250)) {
            reported_chars = parser.char_count;
            last_emit = Some(Instant::now());
            on_progress(reported_chars, started.elapsed().as_millis() as u64);
        }
        if status.is_success() && parser.completed { break; }
    }
    if parser.char_count > reported_chars {
        on_progress(parser.char_count, started.elapsed().as_millis() as u64);
    }
    // A fully framed SSE result or complete JSON document survives a broken
    // HTTP terminator. Partial text must never reach the editable node.
    let result = parser.finish(status.is_success());
    result.map_err(|message| chat_error(
        if let Some(cause) = interruption {
            format!("{message}；响应传输中断：{cause}。未自动重发；HTTP 状态不能确认生成完成或计费，请向平台核对")
        } else { message },
        status, &request_id, &content_type, received, started,
    ))
}

fn chat_error(message: String, status: reqwest::StatusCode, request_id: &str, content_type: &str, received: usize, started: Instant) -> AIError {
    AIError::TaskFailed(format!(
        "文本请求失败：{message}；HTTP {status}；已收 {received} 字节；已等待 {} 秒（总上限 {TIMEOUT_SECONDS} 秒）；content-type={content_type}；request_id={request_id}",
        started.elapsed().as_secs()
    ))
}

#[derive(Default)]
struct ChatBody {
    raw: Vec<u8>,
    pending: Vec<u8>,
    event: Vec<String>,
    sse: bool,
    completed: bool,
    text: String,
    char_count: usize,
}

impl ChatBody {
    fn push(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.raw.extend_from_slice(bytes);
        self.pending.extend_from_slice(bytes);
        while let Some(end) = self.pending.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let line = std::str::from_utf8(&line).map_err(|_| "文本响应包含无效 UTF-8".to_string())?;
            self.line(line.trim_end_matches(['\r', '\n']).trim_start_matches('\u{feff}'))?;
            if self.completed { break; }
        }
        Ok(())
    }

    fn line(&mut self, line: &str) -> Result<(), String> {
        if line.is_empty() {
            return self.dispatch();
        }
        if let Some(data) = line.strip_prefix("data:") {
            self.sse = true;
            self.event.push(data.strip_prefix(' ').unwrap_or(data).to_string());
        } else if line.starts_with(':') || line.starts_with("event:") || line.starts_with("id:") || line.starts_with("retry:") {
            self.sse = true;
        }
        Ok(())
    }

    fn dispatch(&mut self) -> Result<(), String> {
        if self.event.is_empty() { return Ok(()); }
        let data = std::mem::take(&mut self.event).join("\n");
        if data.trim() == "[DONE]" { self.completed = true; return Ok(()); }
        let value: Value = serde_json::from_str(&data).map_err(|_| "模型流式事件不是完整 JSON".to_string())?;
        check_error(&value)?;
        if let Some(choice) = first_choice(&value) {
            let delta = content(choice);
            self.char_count += delta.chars().count();
            self.text.push_str(&delta);
            if let Some(reason) = choice["finish_reason"].as_str().filter(|s| !s.is_empty()) {
                check_finish(reason)?;
                self.completed = true;
            }
        }
        Ok(())
    }

    fn finish(mut self, success: bool) -> Result<String, String> {
        if self.sse {
            // An unterminated event is not a completion marker, even if its JSON
            // happens to parse. The SSE blank-line delimiter is required.
            if !success { return Err("平台返回失败状态".into()); }
            if !self.completed { return Err("模型流式响应未正常结束，结果未收全，请检查平台状态后重试".into()); }
            return nonempty(self.text);
        }
        let value: Value = serde_json::from_slice(&self.raw).map_err(|_| "平台未返回完整的文本 JSON 响应".to_string())?;
        check_error(&value)?;
        if !success { return Err("平台返回失败状态".into()); }
        let choice = first_choice(&value).ok_or_else(|| "文本响应缺少 choices[0]".to_string())?;
        if let Some(reason) = choice["finish_reason"].as_str() { check_finish(reason)?; }
        self.text = content(choice);
        self.char_count = self.text.chars().count();
        nonempty(self.text)
    }
}

fn first_choice(value: &Value) -> Option<&Value> {
    value["choices"].as_array()?.iter().find(|choice| choice["index"].as_u64().unwrap_or(0) == 0)
}

fn content(choice: &Value) -> String {
    let value = choice.get("delta").and_then(|v| v.get("content")).filter(|v| !v.is_null())
        .or_else(|| choice.get("message").and_then(|v| v.get("content")))
        .or_else(|| choice.get("text")).unwrap_or(&Value::Null);
    if let Some(text) = value.as_str() { return text.to_string(); }
    value.as_array().map(|parts| parts.iter().filter_map(|part| {
        part.as_str().or_else(|| part.get("text").and_then(Value::as_str))
    }).collect()).unwrap_or_default()
}

fn check_error(value: &Value) -> Result<(), String> {
    if let Some(error) = value.get("error").filter(|v| !v.is_null()) {
        let message = error.get("message").and_then(Value::as_str).or_else(|| error.as_str()).unwrap_or("平台返回错误");
        return Err(message.chars().take(800).collect());
    }
    Ok(())
}

fn check_finish(reason: &str) -> Result<(), String> {
    match reason {
        "stop" | "" => Ok(()),
        "length" | "max_tokens" => Err("模型输出达到长度上限，结果不完整；请提高平台输出上限或缩短原文后重试".into()),
        "content_filter" => Err("平台内容过滤中止了文本输出".into()),
        _ => Err(format!("模型未正常完成文本输出（finish_reason={reason}）")),
    }
}

fn nonempty(text: String) -> Result<String, String> {
    if text.trim().is_empty() { Err("模型未返回正文（仅推理内容或空响应）".into()) } else { Ok(text) }
}
