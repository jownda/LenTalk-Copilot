//! LenTalk -> local Codex CLI. Never read or persist the CLI's credentials.
mod transport;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;
use transport::Server;

#[tauri::command]
pub async fn codex_cli_models(executable: String) -> Result<Vec<String>, String> {
    timeout(Duration::from_secs(45), async {
        let mut server = Server::connect(&executable, false).await?;
        let mut models = Vec::new();
        let mut cursor = Value::Null;
        loop {
            let page = server.call("model/list", json!({"cursor":cursor})).await?;
            for item in page["data"].as_array().ok_or("protocol")? {
                if let Some(id) = item["model"].as_str().filter(|id| !id.is_empty()) {
                    if item["hidden"] != true && !models.iter().any(|m| m == id) {
                        if item["isDefault"] == true {
                            models.insert(0, id.to_owned());
                        } else {
                            models.push(id.to_owned());
                        }
                    }
                }
            }
            cursor = page["nextCursor"].clone();
            if cursor.is_null() {
                break;
            }
        }
        if models.is_empty() {
            return Err("models".into());
        }
        Ok(models)
    })
    .await
    .map_err(|_| "timeout")?
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Part {
    Text { text: String },
    Image { url: String },
}

#[derive(Deserialize)]
pub struct Request {
    executable: String,
    model: Option<String>,
    image: bool,
    input: Vec<Part>,
    effort: Option<String>,
}

enum Output {
    Text(String),
    Image(Vec<u8>),
}

fn instruction(image: bool) -> &'static str {
    if image {
        "Use only the built-in image_generation tool. Generate exactly one image from the brief and attached references. No commands, external tools, file edits or web access. If unavailable, briefly explain why."
    } else {
        "You are the text model for a LenTalk canvas node. Follow the supplied conversation and its requested output format. Return only the requested answer. Do not use tools, access files, or run commands."
    }
}

async fn run(request: Request) -> Result<Output, String> {
    let mut server = Server::connect(&request.executable, request.image).await?;
    let mut input = Vec::new();
    for part in request.input {
        match part {
            Part::Text { text } => {
                input.push(json!({"type":"text","text":text,"text_elements":[]}))
            }
            Part::Image { url }
                if url.starts_with("data:image/")
                    || url.starts_with("https://")
                    || url.starts_with("http://") =>
            {
                input.push(json!({"type":"image","url":url}))
            }
            _ => return Err("reference".into()),
        }
    }
    // A bare mcp_servers={} is merged with config.toml. Disable each configured
    // server explicitly, including LenTalk's own reverse bridge.
    let config = server.call("config/read", json!({})).await?;
    let mut disabled = json!({});
    if let Some(servers) = config
        .pointer("/config/mcp_servers")
        .and_then(Value::as_object)
    {
        for name in servers.keys() {
            disabled[name] = json!({"enabled":false});
        }
    }
    let thread = server
        .call(
            "thread/start",
            json!({
                "cwd":std::env::temp_dir(), "ephemeral":true, "model":request.model,
                "approvalPolicy":"untrusted", "sandbox":"read-only", "modelProvider":"openai",
                "config":{"mcp_servers":disabled,"project_doc_max_bytes":0},
                "developerInstructions":instruction(request.image)
            }),
        )
        .await?;
    if thread["modelProvider"] != "openai" || thread["sandbox"]["type"] != "readOnly" {
        return Err("permission".into());
    }
    let id = thread["thread"]["id"].as_str().ok_or("protocol")?;
    let turn = server
        .call(
            "turn/start",
            json!({"threadId":id,"input":input,"effort":request.effort}),
        )
        .await?;
    let turn_id = turn["turn"]["id"].as_str().ok_or("protocol")?;
    let mut answer = String::new();
    let mut image = None;
    loop {
        let msg = server.next().await?;
        let params = &msg["params"];
        if params["threadId"] != id {
            continue;
        }
        match msg["method"].as_str() {
            Some("item/completed") if params["turnId"] == turn_id => {
                let item = &params["item"];
                match item["type"].as_str() {
                    Some("agentMessage") if item["phase"] != "commentary" => {
                        answer = item["text"].as_str().unwrap_or_default().trim().to_owned();
                    }
                    Some("imageGeneration") if request.image => {
                        if item["failure"]["type"] == "usageLimitExceeded" {
                            return Err("quota".into());
                        }
                        if item["status"] == "completed" {
                            image = Some(image_bytes(item).await?);
                        }
                    }
                    _ => {}
                }
            }
            Some("turn/completed") if params["turn"]["id"] == turn_id => {
                if params["turn"]["status"] != "completed" {
                    return Err(params["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("failed")
                        .chars()
                        .take(500)
                        .collect());
                }
                if request.image {
                    return image.map(Output::Image).ok_or_else(|| {
                        if answer.is_empty() {
                            "noImage".into()
                        } else {
                            format!("noImage|{}", answer.chars().take(300).collect::<String>())
                        }
                    });
                }
                if answer.is_empty() {
                    return Err("empty".into());
                }
                return Ok(Output::Text(answer));
            }
            _ => {}
        }
    }
}

fn has_image_header(bytes: &[u8]) -> bool {
    image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .is_ok_and(|reader| reader.into_dimensions().is_ok())
}

async fn image_bytes(item: &Value) -> Result<Vec<u8>, String> {
    if let Some(path) = item["savedPath"].as_str() {
        if let Ok(bytes) = tokio::fs::read(path).await {
            if has_image_header(&bytes) {
                return Ok(bytes);
            }
        }
    }
    let result = item["result"].as_str().ok_or("noImage")?;
    let data = result
        .split_once(";base64,")
        .map_or(result, |(_, data)| data);
    let bytes = STANDARD.decode(data).map_err(|_| "noImage")?;
    if !has_image_header(&bytes) {
        return Err("noImage".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn codex_cli_run(app: tauri::AppHandle, request: Request) -> Result<String, String> {
    match timeout(Duration::from_secs(600), run(request))
        .await
        .map_err(|_| "timeout")??
    {
        Output::Text(answer) => Ok(answer),
        Output::Image(bytes) => {
            let format = image::guess_format(&bytes).map_err(|_| "noImage")?;
            let ext = format
                .extensions_str()
                .first()
                .ok_or("noImage")?
                .to_string();
            super::image::persist_image_binary(app, bytes, Some(ext)).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_accept_image_data() {
        assert!(image_bytes(&json!({"result":"dGV4dA=="})).await.is_err());
        assert!(image_bytes(&json!({"fileId":"not-a-path"})).await.is_err());
        assert!(image_bytes(&json!({"result":"iVBORw0KGgo="}))
            .await
            .is_err());
        let mut buffer = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut buffer, image::ImageFormat::Png)
            .unwrap();
        let png = buffer.into_inner();
        let result = json!({"result": STANDARD.encode(&png)});
        assert_eq!(image_bytes(&result).await.unwrap(), png);
        let path = std::env::temp_dir().join(format!("{}.png", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, &png).await.unwrap();
        let saved = image_bytes(&json!({"savedPath": path})).await;
        tokio::fs::remove_file(path).await.unwrap();
        assert_eq!(saved.unwrap(), png);
    }

    #[tokio::test]
    async fn rejects_command_lines_in_executable_setting() {
        assert_eq!(
            codex_cli_models("codex --help".into()).await.unwrap_err(),
            "missing"
        );
    }

    #[tokio::test]
    #[ignore = "requires ChatGPT login and consumes one image generation"]
    async fn live_image() {
        let result = timeout(Duration::from_secs(600), run(Request {
            executable: "codex".into(), model: None, image: true, effort: None,
            input: vec![Part::Text { text: "Generate one square, minimalist illustration: a tiny golden paper boat floating on a deep teal lake, a single round white moon, three fine ripples, subtle paper texture. No lettering.".into() }],
        })).await.unwrap().unwrap();
        let Output::Image(bytes) = result else {
            panic!("expected image")
        };
        let format = image::guess_format(&bytes).unwrap();
        let path = std::env::temp_dir().join(format!(
            "lentalk-codex-{}.{}",
            uuid::Uuid::new_v4(),
            format.extensions_str()[0]
        ));
        tokio::fs::write(&path, bytes).await.unwrap();
        let dimensions = image::image_dimensions(&path).unwrap();
        eprintln!("saved {}x{} {}", dimensions.0, dimensions.1, path.display());
    }

    #[tokio::test]
    #[ignore = "requires local ChatGPT login and uses one text request"]
    async fn live_text() {
        let models = codex_cli_models("codex".into()).await.unwrap();
        let result = timeout(
            Duration::from_secs(240),
            run(Request {
                executable: "codex".into(),
                model: Some(models[0].clone()),
                image: false,
                input: vec![Part::Text {
                    text: "Reply with exactly OK".into(),
                }],
                effort: None,
            }),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(matches!(result,Output::Text(t) if t=="OK"));
    }
}
