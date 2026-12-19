use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliOpenRequest {
    pub url: Option<String>,
    pub urls: Vec<String>,
    pub auto_download: bool,
    pub cookie_file: Option<String>,
    pub download_dir: Option<String>,
}

impl CliOpenRequest {
    pub fn is_empty(&self) -> bool {
        self.url.is_none()
            && self.urls.is_empty()
            && self.cookie_file.is_none()
            && self.download_dir.is_none()
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct CliOptions {
    pub request: CliOpenRequest,
    pub ytdlp_path: Option<PathBuf>,
    pub deno_path: Option<PathBuf>,
}

fn push_unique_url(target: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let trimmed = raw.trim().trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '<' | '>' | ',' | ';' | '`')
    });
    if (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
        && url::Url::parse(trimmed).is_ok()
        && seen.insert(trimmed.to_string())
    {
        target.push(trimmed.to_string());
    }
}

fn collect_urls_from_file(path: &str, target: &mut Vec<String>, seen: &mut HashSet<String>) {
    let Ok(content) = std::fs::read_to_string(path) else {
        return;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        for token in trimmed.split_whitespace() {
            if let Some(pos) = token.find("https://").or_else(|| token.find("http://")) {
                let candidate = &token[pos..];
                let cleaned = candidate.trim_end_matches(|c: char| {
                    matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}' | '"' | '\'' | '>')
                });
                push_unique_url(target, seen, cleaned);
            }
        }
    }
}

pub fn parse_cli_args<I, S>(args: I) -> CliOptions
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut options = CliOptions::default();
    let mut collected_urls: Vec<String> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut args = args.into_iter().map(Into::into).peekable();

    while let Some(argument) = args.next() {
        let (flag, inline_value) = argument
            .split_once('=')
            .map_or((argument.as_str(), None), |(flag, value)| {
                (flag, Some(value.to_string()))
            });

        let mut value = || inline_value.clone().or_else(|| args.next());
        match flag {
            "--url" => {
                if let Some(raw) = value().filter(|item| !item.is_empty()) {
                    push_unique_url(&mut collected_urls, &mut seen_urls, &raw);
                }
            }
            "--urls-file" => {
                if let Some(path) = value().filter(|item| !item.is_empty()) {
                    collect_urls_from_file(&path, &mut collected_urls, &mut seen_urls);
                }
            }
            "--auto-download" => {
                options.request.auto_download = true;
            }
            "--cookies" => options.request.cookie_file = value().filter(|item| !item.is_empty()),
            "--dir" => options.request.download_dir = value().filter(|item| !item.is_empty()),
            "--yt-dlp-path" => {
                options.ytdlp_path = value().filter(|item| !item.is_empty()).map(PathBuf::from)
            }
            "--deno-path" => {
                options.deno_path = value().filter(|item| !item.is_empty()).map(PathBuf::from)
            }
            _ if argument.starts_with("https://") || argument.starts_with("http://") => {
                push_unique_url(&mut collected_urls, &mut seen_urls, &argument);
            }
            _ if argument.starts_with("ytdlp-gui://") => {
                if let Ok(parsed) = url::Url::parse(&argument) {
                    if parsed.host_str() == Some("download") {
                        for (k, v) in parsed.query_pairs() {
                            if k == "url" && !v.is_empty() {
                                push_unique_url(&mut collected_urls, &mut seen_urls, &v);
                                break;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if collected_urls.len() == 1 {
        options.request.url = collected_urls.into_iter().next();
    } else if collected_urls.len() > 1 {
        options.request.url = collected_urls.first().cloned();
        options.request.urls = collected_urls;
    }

    options
}

#[cfg(test)]
mod tests {
    use super::{parse_cli_args, CliOpenRequest};
    use std::path::PathBuf;

    #[test]
    fn parses_automation_flags_in_both_supported_forms() {
        let parsed = parse_cli_args([
            "ydl-gui",
            "--url=https://example.com/video",
            "--cookies",
            "/tmp/cookies.txt",
            "--dir=/tmp/downloads",
            "--yt-dlp-path",
            "/opt/tools/yt-dlp",
            "--deno-path=/opt/tools/deno",
        ]);

        assert_eq!(
            parsed.request,
            CliOpenRequest {
                url: Some("https://example.com/video".to_string()),
                urls: Vec::new(),
                auto_download: false,
                cookie_file: Some("/tmp/cookies.txt".to_string()),
                download_dir: Some("/tmp/downloads".to_string()),
            }
        );
        assert_eq!(parsed.ytdlp_path, Some(PathBuf::from("/opt/tools/yt-dlp")));
        assert_eq!(parsed.deno_path, Some(PathBuf::from("/opt/tools/deno")));
    }

    #[test]
    fn accepts_a_positional_http_url() {
        let parsed = parse_cli_args(["ydl-gui", "https://example.com/video"]);
        assert_eq!(
            parsed.request.url.as_deref(),
            Some("https://example.com/video")
        );
        assert!(parsed.request.urls.is_empty());
    }

    #[test]
    fn parses_multiple_urls_from_flags_and_file_with_auto_download() {
        let temp_path = std::env::temp_dir().join(format!(
            "yt_dlp_gui_cli_urls_{}.txt",
            std::process::id()
        ));
        std::fs::write(
            &temp_path,
            "# comment line\nhttps://example.com/two,\nCheck https://example.com/three.\nhttps://example.com/one\n",
        )
        .unwrap();

        let parsed = parse_cli_args([
            "ydl-gui",
            "--url",
            "https://example.com/one",
            "--urls-file",
            temp_path.to_str().unwrap(),
            "--auto-download",
        ]);

        let _ = std::fs::remove_file(&temp_path);

        assert_eq!(
            parsed.request.url.as_deref(),
            Some("https://example.com/one")
        );
        assert_eq!(
            parsed.request.urls,
            vec![
                "https://example.com/one".to_string(),
                "https://example.com/two".to_string(),
                "https://example.com/three".to_string(),
            ]
        );
        assert!(parsed.request.auto_download);
    }
}
