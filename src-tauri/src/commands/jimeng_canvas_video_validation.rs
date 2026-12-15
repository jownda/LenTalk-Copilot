//! Local preflight for the verified Seedance 2.5 sample specification (CLI 1.5.2).
//! Do not apply mode-specific media limits to unrelated models or silently change inputs.
use std::path::PathBuf;
use super::jimeng_cli::GenerateJimengCanvasVideoRequest;

fn count(values: &Option<Vec<String>>) -> usize {
    values.as_deref().unwrap_or_default().iter().filter(|s| !s.trim().is_empty()).count()
}

pub(super) fn validate(request: &GenerateJimengCanvasVideoRequest) -> Result<(), String> {
    if request.model != "seedance_2.5_draft" {
        return Ok(());
    }
    if !(4..=30).contains(&request.duration) {
        return Err(format!("Seedance 2.5 样片支持 4–30 秒，实际请求为 {} 秒。请调整节点时长。", request.duration));
    }
    if !request.resolution.eq_ignore_ascii_case("480p") {
        return Err(format!("Seedance 2.5 样片生成只支持 480p，实际请求为 {}。", request.resolution));
    }
    if !["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].contains(&request.aspect_ratio.as_str()) {
        return Err(format!("Seedance 2.5 样片不支持画幅 {}。", request.aspect_ratio));
    }
    let (images, videos, audios) = (count(&request.reference_images), count(&request.reference_videos), count(&request.reference_audio));
    match request.mode.as_str() {
        "t2v" if images + videos + audios == 0 => Ok(()),
        "first_last_frame" if (1..=2).contains(&images) && videos + audios == 0 => Ok(()),
        "m2v" if (1..=50).contains(&(images + videos + audios)) && images <= 30 && videos <= 10 && audios <= 10 => Ok(()),
        "t2v" => Err("文生视频模式不能包含参考素材。".into()),
        "first_last_frame" => Err("首尾帧模式需要 1–2 张图片，不能包含视频或音频参考。".into()),
        "m2v" => Err(format!("Seedance 2.5 样片多模态参考支持总计 1–50 份素材，最多 30 张图、10 段视频、10 段音频；实际为 {images} 张图、{videos} 段视频、{audios} 段音频。")),
        _ => Err(format!("Seedance 2.5 样片不支持生成模式 {}。", request.mode)),
    }
}

pub(super) fn validate_images(model: &str, mode: &str, paths: &[PathBuf]) -> Result<(), String> {
    if model != "seedance_2.5_draft" || mode != "m2v" {
        return Ok(());
    }
    for (index, path) in paths.iter().enumerate() {
        let fail = |detail| format!("第 {} 张参考图：{detail}（Seedance 2.5 样片多模态参考要求）。", index + 1);
        let size = std::fs::metadata(path).map_err(|_| fail("无法读取图片文件".into()))?.len();
        if size > 50 * 1024 * 1024 {
            return Err(fail("文件超过 50 MiB，请缩小文件后再生成".into()));
        }
        let (width, height) = image::ImageReader::open(path)
            .ok().and_then(|r| r.with_guessed_format().ok())
            .and_then(|r| r.into_dimensions().ok())
            .ok_or_else(|| fail("无法识别图片尺寸，请重新导入有效的图片".into()))?;
        if width < 300 || height < 300 || width > 8192 || height > 8192 {
            return Err(fail(format!("尺寸为 {width}×{height}，宽和高都必须在 300–8192 像素之间，请调整原图尺寸")));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reported_request() -> GenerateJimengCanvasVideoRequest {
        serde_json::from_value(serde_json::json!({"executable":"dreamina-canvas", "prompt":"test",
            "model":"seedance_2.5_draft","mode":"m2v","duration":15,"aspectRatio":"9:16",
            "resolution":"480p","referenceImages":["one","two","three"]})).unwrap()
    }

    #[test]
    fn reported_settings_are_supported_and_invalid_duration_is_actionable() {
        let mut request = reported_request();
        assert!(validate(&request).is_ok());
        request.duration = 0;
        assert!(validate(&request).unwrap_err().contains("实际请求为 0 秒"));
        request.duration = 31;
        assert!(validate(&request).is_err());
        request.duration = 30;
        assert!(validate(&request).is_ok());
    }

    #[test]
    fn mode_limits_do_not_silently_discard_materials() {
        let mut request = reported_request();
        request.mode = "first_last_frame".into();
        assert!(validate(&request).is_err());
        request.mode = "t2v".into();
        assert!(validate(&request).is_err());
        request.mode = "m2v".into();
        request.reference_images = Some(vec!["image".into(); 31]);
        assert!(validate(&request).is_err());
        request.model = "another_model".into();
        assert!(validate(&request).is_ok());
    }

    #[test]
    fn checks_actual_image_dimensions_only_in_declared_mode() {
        let dir = std::env::temp_dir().join(format!("lentalk-preflight-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ref.png");
        image::RgbImage::new(299, 300).save(&path).unwrap();
        let paths = vec![path.clone()];
        let error = validate_images("seedance_2.5_draft", "m2v", &paths).unwrap_err();
        assert!(error.contains("第 1 张"));
        assert!(error.contains("299×300"));
        assert!(validate_images("seedance_2.5_draft", "first_last_frame", &paths).is_ok());
        image::RgbImage::new(300, 300).save(&path).unwrap();
        assert!(validate_images("seedance_2.5_draft", "m2v", &paths).is_ok());
        std::fs::write(&path, b"not an image").unwrap();
        assert!(validate_images("seedance_2.5_draft", "m2v", &paths).unwrap_err().contains("无法识别图片"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
