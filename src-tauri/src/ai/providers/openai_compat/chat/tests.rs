use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn parse(chunks: &[&[u8]]) -> Result<String, String> {
    let mut body = ChatBody::default();
    for chunk in chunks { body.push(chunk)?; }
    body.finish(true)
}

#[test]
fn parses_split_utf8_and_multiline_events() {
    let raw = "data: {\"choices\":[{\"delta\":{\"content\":\"修改✓\"},\n\
        data: \"finish_reason\":null}]}\r\n\r\n\
        data: [DONE]\n\n";
    let chunks: Vec<&[u8]> = raw.as_bytes().chunks(1).collect();
    assert_eq!(parse(&chunks).unwrap(), "修改✓");
}

#[test]
fn accepts_json_content_parts_and_complete_documents() {
    let raw = br#"{"choices":[{"message":{"content":[{"type":"text","text":"edited"}]},"finish_reason":"stop"}]}"#;
    assert_eq!(parse(&[raw]).unwrap(), "edited");
    assert!(parse(&[&raw[..raw.len()-1]]).unwrap_err().contains("完整"));
}

#[test]
fn rejects_partial_stream_and_unframed_completion() {
    let raw = b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
    assert!(parse(&[raw]).unwrap_err().contains("未正常结束"));
    assert!(parse(&[raw, b"data: [DONE]\n"]).unwrap_err().contains("未正常结束"));
    assert_eq!(parse(&[raw, b"data: [DONE]\n\n"]).unwrap(), "partial");
}

#[test]
fn rejects_length_filter_tool_calls_and_reasoning_only() {
    for reason in ["length", "content_filter", "tool_calls"] {
        let raw = format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"partial\"}},\"finish_reason\":\"{reason}\"}}]}}\n\n");
        assert!(parse(&[raw.as_bytes()]).is_err());
        let json = json!({"choices":[{"message":{"content":"partial"},"finish_reason":reason}]}).to_string();
        assert!(parse(&[json.as_bytes()]).is_err());
    }
    assert!(parse(&[b"data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"thinking\"},\"finish_reason\":\"stop\"}]}\n\n"]).unwrap_err().contains("正文"));
    assert_eq!(parse(&[b"data: {\"error\":{\"message\":\"upstream failure\"}}\n\n"]).unwrap_err(), "upstream failure");
}

#[test]
fn stream_fallback_requires_the_actual_parameter_name() {
    assert!(stream_unsupported("stream parameter is not supported"));
    assert!(!stream_unsupported("upstream model is not supported"));
    assert!(!stream_unsupported("响应传输中断；HTTP 400；content-type=text/event-stream"));
}

async fn fixture(response: String, hold_open: bool) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buffer = vec![0; 8192];
        let _ = socket.read(&mut buffer).await.unwrap();
        socket.write_all(response.as_bytes()).await.unwrap();
        if hold_open { tokio::time::sleep(Duration::from_secs(3)).await; }
    });
    (endpoint, handle)
}

async fn read_fixture(response: String, hold_open: bool) -> Result<String, AIError> {
    read_fixture_with_progress(response, hold_open, &mut |_, _| {}).await
}

async fn read_fixture_with_progress<F>(
    response: String,
    hold_open: bool,
    on_progress: &mut F,
) -> Result<String, AIError>
where
    F: FnMut(usize, u64),
{
    let (endpoint, handle) = fixture(response, hold_open).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let mut never_cancel = || false;
    let result = tokio::time::timeout(Duration::from_secs(1), async {
        let response = client.get(endpoint).send().await.unwrap();
        read_response(response, Instant::now(), on_progress, &mut never_cancel).await
    }).await.expect("must stop on protocol completion without waiting for socket close");
    handle.abort();
    result
}

#[tokio::test]
async fn stops_on_finish_reason_while_http_socket_is_open() {
    let response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"edited\"},\"finish_reason\":\"stop\"}]}\n\n";
    assert_eq!(read_fixture(response.into(), true).await.unwrap(), "edited");
}

#[tokio::test]
async fn reports_streamed_character_progress() {
    let response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"修改\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"✓\"},\"finish_reason\":\"stop\"}]}\n\n";
    let mut progress: Vec<usize> = Vec::new();
    let result = read_fixture_with_progress(response.into(), true, &mut |chars, _| progress.push(chars)).await.unwrap();
    assert_eq!(result, "修改✓");
    assert!(!progress.is_empty());
    assert_eq!(*progress.last().unwrap(), 3);
}

#[tokio::test]
async fn cancellation_aborts_even_while_waiting_for_silent_server() {
    let (endpoint, handle) = fixture(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".to_string(),
        true,
    ).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let result = tokio::time::timeout(Duration::from_secs(1), async {
        let response = client.get(endpoint).send().await.unwrap();
        read_response(response, Instant::now(), &mut |_, _| {}, &mut || true).await
    }).await.expect("must abort promptly when cancelled");
    handle.abort();
    assert!(result.unwrap_err().to_string().contains("已取消"));
}

#[tokio::test]
async fn rescues_complete_json_from_broken_http_termination() {
    let body = r#"{"choices":[{"message":{"content":"edited"}}]}"#;
    let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()+100);
    assert_eq!(read_fixture(response, false).await.unwrap(), "edited");
}

#[tokio::test]
async fn interrupted_json_has_text_diagnostics_and_request_id() {
    let response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nx-request-id: req-text-test\r\nContent-Length: 500\r\n\r\n{\"choices\":[";
    let error = read_fixture(response.into(), false).await.unwrap_err().to_string();
    assert!(error.contains("request_id=req-text-test"));
    assert!(error.contains("已收 12 字节"));
    assert!(error.contains("未自动重发"));
    assert!(!error.contains("4K") && !error.contains("2K") && !error.contains("已受理"));
}

#[tokio::test]
async fn non_success_status_cannot_become_a_successful_completion() {
    let body = r#"{"choices":[{"message":{"content":"should not apply"}}]}"#;
    let response = format!("HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
    assert!(read_fixture(response, false).await.unwrap_err().to_string().contains("HTTP 500"));
}

async fn request_server(responses: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<Value>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let mut requests = Vec::new();
        for response in responses {
            let Ok(Ok((mut socket, _))) = tokio::time::timeout(Duration::from_secs(2), listener.accept()).await else { break; };
            let mut request = Vec::new();
            loop {
                let mut bytes = [0; 4096];
                let size = socket.read(&mut bytes).await.unwrap();
                if size == 0 { break; }
                request.extend_from_slice(&bytes[..size]);
                if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    let length: usize = headers.lines().find_map(|line| line.strip_prefix("content-length:").and_then(|s| s.trim().parse().ok())).unwrap();
                    if request.len() >= end + 4 + length {
                        requests.push(serde_json::from_slice(&request[end+4..end+4+length]).unwrap());
                        break;
                    }
                }
            }
            socket.write_all(response.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
        }
        requests
    });
    (endpoint, handle)
}

fn http_json(status: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len())
}

#[tokio::test]
async fn explicit_stream_rejection_allows_only_one_non_stream_fallback() {
    let (endpoint, server) = request_server(vec![
        http_json("400 Bad Request", r#"{"error":{"message":"stream parameter not supported"}}"#),
        http_json("200 OK", r#"{"choices":[{"message":{"content":"edited"}}]}"#),
    ]).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    assert_eq!(complete_with_client(&client, &endpoint, "test", "text", &[]).await.unwrap(), "edited");
    let requests = server.await.unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["stream"], true);
    assert!(requests[1].get("stream").is_none());
    assert_eq!(requests[0]["messages"], requests[1]["messages"]);
}

#[tokio::test]
async fn truncated_or_server_failed_requests_are_not_replayed() {
    for response in [
        "HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"choices\":[".to_string(),
        http_json("500 Internal Server Error", r#"{"error":{"message":"stream not supported"}}"#),
        "HTTP/1.1 400 Bad Request\r\nContent-Length: 500\r\n\r\n{\"error\":{\"message\":\"stream not supported".to_string(),
    ] {
        let (endpoint, server) = request_server(vec![response, http_json("200 OK", "{}")]).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        assert!(complete_with_client(&client, &endpoint, "test", "text", &[]).await.is_err());
        assert_eq!(server.await.unwrap().len(), 1);
    }
}
