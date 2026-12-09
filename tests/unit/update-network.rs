use super::*;
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    sync::mpsc,
    thread,
};

#[test]
fn authored_error_messages_keep_their_original_utf8_for_ui_translation() {
    assert_eq!(
        Failure::new(FailureKind::Timeout).to_string(),
        "Güncelleme sunucusu zamanında yanıt vermedi. Daha sonra tekrar dene."
    );
    assert_eq!(
        Failure::new(FailureKind::Network).to_string(),
        "Güncelleme sunucusuna bağlanılamadı. İnternet veya proxy ayarlarını kontrol et."
    );
}

fn fixture_response(stream: &mut std::net::TcpStream, response: &[u8]) {
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut request = BufReader::new(&mut *stream);
    loop {
        let mut line = String::new();
        if request.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
            break;
        }
    }
    stream.write_all(response).unwrap();
}

#[test]
fn update_redirects_resolve_each_destination_without_resetting_the_deadline() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let origin = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = thread::spawn(move || {
        let (mut first, _) = listener.accept().unwrap();
        fixture_response(&mut first,b"HTTP/1.1 302 Found\r\nLocation: /asset\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let (mut second, _) = listener.accept().unwrap();
        fixture_response(
            &mut second,
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        );
    });
    let mut paths = Vec::new();
    let response = get_update_with(
        origin.as_str(),
        Duration::from_secs(3),
        Some(&origin),
        |url| {
            paths.push(url.path().to_owned());
            Ok(Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .build()
                .unwrap())
        },
    )
    .unwrap();
    assert_eq!(response.text().unwrap(), "ok");
    assert_eq!(paths, ["/", "/asset"]);
    server.join().unwrap();
}

#[test]
fn a_redirect_cannot_contact_an_unapproved_host_or_expose_its_query() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let origin = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let marker = uuid::Uuid::new_v4().to_string();
    let response=format!("HTTP/1.1 302 Found\r\nLocation: https://example.invalid/?opaque={marker}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        fixture_response(&mut stream, response.as_bytes());
    });
    let mut calls = 0;
    let error = get_update_with(
        origin.as_str(),
        Duration::from_secs(3),
        Some(&origin),
        |_| {
            calls += 1;
            Ok(Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .build()
                .unwrap())
        },
    )
    .unwrap_err();
    let detail = error.downcast_ref::<Failure>().unwrap();
    assert_eq!(detail.kind, FailureKind::Untrusted);
    assert_eq!(detail.stage, Some(TransferStage::Response));
    assert_eq!(calls, 1);
    assert!(!serde_json::to_string(detail).unwrap().contains(&marker));
    assert!(!error.to_string().contains(&marker));
    server.join().unwrap();
}

#[test]
fn redirected_body_timeouts_keep_their_stage() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let origin = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let (finish, finished) = mpsc::channel();
    let server = thread::spawn(move || {
        let (mut first, _) = listener.accept().unwrap();
        thread::sleep(Duration::from_millis(100));
        fixture_response(&mut first,b"HTTP/1.1 302 Found\r\nLocation: /asset\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let (mut second, _) = listener.accept().unwrap();
        fixture_response(
            &mut second,
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{",
        );
        let _ = finished.recv_timeout(Duration::from_secs(2));
    });
    let response = get_update_with(
        origin.as_str(),
        Duration::from_millis(350),
        Some(&origin),
        |_| {
            Ok(Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .build()
                .unwrap())
        },
    )
    .unwrap();
    let Err(error) = parse_release_response(response, "latest") else {
        panic!("Expected a body timeout");
    };
    let detail = error.downcast_ref::<Failure>().unwrap();
    assert_eq!(detail.kind, FailureKind::Timeout);
    assert_eq!(detail.stage, Some(TransferStage::Body));
    finish.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn proxy_failures_use_the_typed_error_and_only_persist_safe_metadata() {
    let marker = uuid::Uuid::new_v4().to_string();
    let url = url::Url::parse(&format!("https://github.com/?opaque={marker}")).unwrap();
    for (error_kind, expected) in [
        (std::io::ErrorKind::TimedOut, FailureKind::Timeout),
        (std::io::ErrorKind::InvalidData, FailureKind::Network),
    ] {
        let raw = std::io::Error::new(error_kind, format!("synthetic timeout {marker}"));
        let error = proxy_failure(anyhow::Error::from(raw).context("resolving route"), &url);
        let detail = error.downcast_ref::<Failure>().unwrap();
        assert_eq!(detail.kind, expected);
        assert_eq!(detail.stage, Some(TransferStage::Proxy));
        assert_eq!(detail.host, Some(UpdateHost::Github));
        assert!(detail.native_code.is_none());
        assert!(!serde_json::to_string(detail).unwrap().contains(&marker));
        assert!(!format!("{error:#}").contains(&marker));
    }
}

#[test]
fn proxy_discovery_consumes_the_transfer_budget_before_any_request() {
    let address = "https://github.com/";
    let error = get_update_with(address, Duration::from_millis(1), None, |_| {
        thread::sleep(Duration::from_millis(10));
        Ok(Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .build()
            .unwrap())
    })
    .unwrap_err();
    let detail = error.downcast_ref::<Failure>().unwrap();
    assert_eq!(detail.kind, FailureKind::Timeout);
    assert_eq!(detail.stage, Some(TransferStage::Proxy));
}

#[test]
fn public_destinations_stay_pinned_and_old_error_caches_remain_readable() {
    for address in [
        "http://github.com/",
        "https://github.com:8443/",
        "https://account@github.com/",
        "https://github.com.example.invalid/",
        "https://example.invalid/",
    ] {
        assert!(!allowed_transfer(&url::Url::parse(address).unwrap(), None));
    }
    for address in [
        "https://github.com/",
        "https://release-assets.githubusercontent.com/",
        "https://objects.githubusercontent.com/",
    ] {
        assert!(allowed_transfer(&url::Url::parse(address).unwrap(), None));
    }
    assert_eq!(
        allowed_transfer(
            &url::Url::parse("https://buildwithailab.github.io/").unwrap(),
            None
        ),
        cfg!(target_os = "macos")
    );
    let failure: Failure =
        serde_json::from_value(json!({"kind":"timeout","retry_at":null,"http_status":null}))
            .unwrap();
    assert!(failure.stage.is_none() && failure.host.is_none());
    let url = url::Url::parse("https://github.com/?opaque=generated").unwrap();
    let failure = transfer_failure(
        Failure::error(FailureKind::Timeout),
        TransferStage::Request,
        &url,
    );
    let json = serde_json::to_value(failure.downcast_ref::<Failure>().unwrap()).unwrap();
    assert_eq!(json["host"], "github.com");
    assert!(!json.to_string().contains("opaque"));
}
