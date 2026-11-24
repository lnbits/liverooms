use iroh::endpoint::{RecvStream, RelayMode, SendStream, presets};
use iroh::{Endpoint, RelayMap, RelayUrl};

pub const ALPN: &[u8] = b"lnbits/liverooms/1";
pub const MAX_FRAME: usize = 1_048_576;

pub async fn read_frame(stream: &mut RecvStream) -> Result<Vec<u8>, String> {
    let mut length = [0u8; 4];
    stream
        .read_exact(&mut length)
        .await
        .map_err(|_| "Connection closed")?;
    let size = u32::from_be_bytes(length) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err("Invalid frame length".into());
    }
    let mut data = vec![0; size];
    stream
        .read_exact(&mut data)
        .await
        .map_err(|_| "Incomplete frame")?;
    Ok(data)
}

pub async fn write_frame(stream: &mut SendStream, data: &[u8]) -> Result<(), String> {
    if data.is_empty() || data.len() > MAX_FRAME {
        return Err("Invalid frame length".into());
    }
    stream
        .write_all(&(data.len() as u32).to_be_bytes())
        .await
        .map_err(|_| "Connection closed")?;
    stream
        .write_all(data)
        .await
        .map_err(|_| "Connection closed")?;
    Ok(())
}

pub async fn create_endpoint(
    urls: Vec<String>,
    secret: Option<iroh::SecretKey>,
) -> Result<Endpoint, String> {
    if urls.is_empty() || urls.len() > 8 {
        return Err("Choose one to eight relays".into());
    }
    let mut relays = Vec::new();
    for url in urls {
        let parsed: RelayUrl = url.parse().map_err(|_| "Invalid relay URL")?;
        if parsed.scheme() != "https"
            || parsed.path() != "/"
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("Use HTTPS relay origins".into());
        }
        relays.push(parsed);
    }
    let builder = Endpoint::builder(presets::Minimal);
    #[cfg(not(target_arch = "wasm32"))]
    let builder = builder.clear_ip_transports();
    let builder = match secret {
        Some(key) => builder.secret_key(key),
        None => builder,
    };
    builder
        .alpns(vec![ALPN.to_vec()])
        .relay_mode(RelayMode::Custom(RelayMap::from_iter(relays)))
        .bind()
        .await
        .map_err(|_| "Could not start Iroh endpoint".into())
}

#[cfg(target_arch = "wasm32")]
mod browser {
    use super::*;
    use futures_util::lock::Mutex;
    use iroh::{EndpointAddr, endpoint::Connection};
    use n0_future::time::{Duration, timeout};
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct RoomEndpoint {
        endpoint: Endpoint,
    }

    #[wasm_bindgen]
    impl RoomEndpoint {
        pub async fn create(relays: Vec<String>) -> Result<RoomEndpoint, JsError> {
            Ok(Self {
                endpoint: create_endpoint(relays, None)
                    .await
                    .map_err(|e| JsError::new(&e))?,
            })
        }
        pub async fn online(&self) -> Result<(), JsError> {
            timeout(Duration::from_secs(20), self.endpoint.online())
                .await
                .map_err(|_| JsError::new("Relay connection timed out"))?;
            Ok(())
        }
        pub fn id(&self) -> String {
            self.endpoint.id().to_string()
        }
        pub async fn connect(
            &self,
            peer: String,
            relay: String,
        ) -> Result<RoomConnection, JsError> {
            let address = EndpointAddr::new(
                peer.parse()
                    .map_err(|_| JsError::new("Invalid broadcaster ID"))?,
            )
            .with_relay_url(
                relay
                    .parse()
                    .map_err(|_| JsError::new("Invalid broadcaster relay"))?,
            );
            let connection = timeout(
                Duration::from_secs(20),
                self.endpoint.connect(address, ALPN),
            )
            .await
            .map_err(|_| JsError::new("Broadcaster connection timed out"))?
            .map_err(|_| JsError::new("Could not connect to broadcaster"))?;
            let (send, recv) = connection
                .open_bi()
                .await
                .map_err(|_| JsError::new("Could not open room stream"))?;
            Ok(RoomConnection {
                connection,
                send: Mutex::new(send),
                recv: Mutex::new(recv),
            })
        }
        pub async fn close(&self) {
            self.endpoint.close().await;
        }
    }

    #[wasm_bindgen]
    pub struct RoomConnection {
        connection: Connection,
        send: Mutex<SendStream>,
        recv: Mutex<RecvStream>,
    }

    #[wasm_bindgen]
    impl RoomConnection {
        pub async fn send(&self, data: Vec<u8>) -> Result<(), JsError> {
            write_frame(&mut *self.send.lock().await, &data)
                .await
                .map_err(|e| JsError::new(&e))
        }
        pub async fn receive(&self) -> Result<Vec<u8>, JsError> {
            read_frame(&mut *self.recv.lock().await)
                .await
                .map_err(|e| JsError::new(&e))
        }
        pub fn close(&self) {
            self.connection.close(0u8.into(), b"left");
        }
    }
}
