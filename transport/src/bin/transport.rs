use iroh::{SecretKey, endpoint::Connection};
use liverooms_transport::{ALPN, MAX_FRAME, create_endpoint, read_frame, write_frame};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{Mutex, mpsc},
    time::timeout,
};

type Clients = Arc<Mutex<HashMap<u64, (Connection, mpsc::Sender<Vec<u8>>, Arc<AtomicUsize>)>>>;
const MAX_QUEUED_BYTES: usize = 4 * 1024 * 1024;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        return Err("Usage: liverooms-transport KEY_FILE HTTPS_RELAY...".into());
    }
    let secret = load_key(Path::new(&args[0]))?;
    let endpoint = create_endpoint(args[1..].to_vec(), Some(secret)).await?;
    timeout(Duration::from_secs(30), endpoint.online()).await?;
    let relay = endpoint
        .addr()
        .relay_urls()
        .next()
        .map(ToString::to_string)
        .ok_or("Relay unavailable")?;
    let (events, mut received) = mpsc::channel::<Vec<u8>>(64);
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(packet) = received.recv().await {
            stdout
                .write_all(&(packet.len() as u32).to_be_bytes())
                .await?;
            stdout.write_all(&packet).await?;
            stdout.flush().await?;
        }
        Ok::<(), std::io::Error>(())
    });
    emit(
        &events,
        json!({"event":"ready","endpoint":endpoint.id().to_string(),"relay":relay}),
        &[],
    )
    .await?;
    let clients: Clients = Arc::new(Mutex::new(HashMap::new()));
    let sequence = AtomicU64::new(1);
    let input_clients = clients.clone();
    let mut stdin_task: tokio::task::JoinHandle<Result<(), std::io::Error>> =
        tokio::spawn(async move {
            let mut stdin = tokio::io::stdin();
            loop {
                let size = stdin.read_u32().await? as usize;
                if size > MAX_FRAME + 8192 || size < 6 {
                    return Err(std::io::Error::other("Invalid IPC length"));
                }
                let mut bytes = vec![0; size];
                stdin.read_exact(&mut bytes).await?;
                let header_size = u32::from_be_bytes(
                    bytes[..4]
                        .try_into()
                        .map_err(|_| std::io::Error::other("Invalid IPC"))?,
                ) as usize;
                if header_size > 8192 || header_size + 4 > size {
                    return Err(std::io::Error::other("Invalid IPC header"));
                }
                let header: Value = serde_json::from_slice(&bytes[4..4 + header_size])?;
                let Some(id) = header["connection"].as_u64() else {
                    continue;
                };
                let guard = input_clients.lock().await;
                if let Some((connection, sender, queued)) = guard.get(&id) {
                    if header["event"] == "close" {
                        connection.close(1u8.into(), b"room closed");
                    } else if header["event"] == "send" {
                        let data = bytes[4 + header_size..].to_vec();
                        let length = data.len();
                        let previous = queued.fetch_add(length, Ordering::AcqRel);
                        if previous + length > MAX_QUEUED_BYTES || sender.try_send(data).is_err() {
                            queued.fetch_sub(length, Ordering::AcqRel);
                            connection.close(1u8.into(), b"slow consumer");
                        }
                    }
                }
            }
        });
    let slots = Arc::new(tokio::sync::Semaphore::new(128));
    let mut diagnostics = tokio::time::interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => break,
            _ = &mut stdin_task => break,
            _ = diagnostics.tick() => {
                let metrics = &endpoint.metrics().socket;
                emit(&events, json!({"event":"metrics", "relay_sent":metrics.send_relay.get(), "relay_received":metrics.recv_data_relay.get(), "rate_limited":metrics.relay_conns_ratelimited.get()}), &[]).await?;
            }
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else { break };
                let Ok(permit)=slots.clone().try_acquire_owned() else { incoming.refuse(); continue; };
                let events=events.clone();let clients=clients.clone();let id=sequence.fetch_add(1,Ordering::Relaxed);
                tokio::spawn(async move {
                    let _permit=permit;
                    let result=serve(incoming,id,clients.clone(),events.clone()).await;
                    if let Some((c,_,_))=clients.lock().await.remove(&id) { c.close(0u8.into(),b"closed"); }
                    let _=emit(&events,json!({"event":"closed","connection":id,"reason":result.err()}),&[]).await;
                });
            }
        }
    }
    endpoint.close().await;
    stdin_task.abort();
    writer.abort();
    Ok(())
}

async fn serve(
    incoming: iroh::endpoint::Incoming,
    id: u64,
    clients: Clients,
    events: mpsc::Sender<Vec<u8>>,
) -> Result<(), String> {
    let connection = timeout(Duration::from_secs(10), incoming)
        .await
        .map_err(|_| "Handshake timeout")?
        .map_err(|_| "Handshake failed")?;
    if connection.alpn() != ALPN {
        return Err("Wrong protocol".into());
    }
    let (mut send, mut recv) = timeout(Duration::from_secs(10), connection.accept_bi())
        .await
        .map_err(|_| "Stream timeout")?
        .map_err(|_| "Stream failed")?;
    // A late join replays a bounded keyframe burst. Bound bytes as well as
    // packet count, allowing small audio/video blocks to arrive together.
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(4096);
    let queued = Arc::new(AtomicUsize::new(0));
    clients
        .lock()
        .await
        .insert(id, (connection.clone(), tx, queued.clone()));
    emit(
        &events,
        json!({"event":"open","connection":id,"peer":connection.remote_id().to_string()}),
        &[],
    )
    .await?;
    let mut sending = tokio::spawn(async move {
        while let Some(data) = rx.recv().await {
            let result = timeout(Duration::from_secs(5), write_frame(&mut send, &data)).await;
            queued.fetch_sub(data.len(), Ordering::AcqRel);
            result.map_err(|_| "Slow consumer")??;
        }
        Ok::<(), String>(())
    });
    let receiving = async {
        loop {
            let bytes = timeout(Duration::from_secs(15), read_frame(&mut recv))
                .await
                .map_err(|_| "Inactive connection")??;
            emit(&events, json!({"event":"frame","connection":id}), &bytes).await?;
        }
        #[allow(unreachable_code)]
        Ok::<(), String>(())
    };
    let result = tokio::select! {
        result=receiving=>result,
        result=&mut sending=>result.map_err(|_|"Writer stopped".to_string())?,
    };
    sending.abort();
    result
}

async fn emit(sender: &mpsc::Sender<Vec<u8>>, header: Value, payload: &[u8]) -> Result<(), String> {
    let json = serde_json::to_vec(&header).map_err(|_| "IPC encoding failed")?;
    let mut data = Vec::with_capacity(4 + json.len() + payload.len());
    data.extend_from_slice(&(json.len() as u32).to_be_bytes());
    data.extend(json);
    data.extend_from_slice(payload);
    sender
        .send(data)
        .await
        .map_err(|_| "Broadcaster closed".into())
}

fn load_key(path: &Path) -> Result<SecretKey, Box<dyn std::error::Error>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(SecretKey::from_bytes(
            &bytes.try_into().map_err(|_| "Invalid endpoint key file")?,
        )),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            use std::io::Write;
            let key = SecretKey::generate();
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(path)?;
            file.write_all(&key.to_bytes())?;
            file.sync_all()?;
            Ok(key)
        }
        Err(e) => Err(e.into()),
    }
}
