"""Run the built component against real LNbits storage, routes and host imports.

Uses a disposable database and a fake funding boundary; never touches live funds.
"""

# ruff: noqa: S101 -- assertions are intentional in this integration test.

import asyncio
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import AsyncMock, patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
CORE = Path(os.environ["LNBITS_CORE_PATH"]).resolve()


async def check():
    from lnbits.core.helpers import migrate_databases
    from lnbits.core.models.extensions import InstallableExtension
    from lnbits.core.models.payments import Payment
    from lnbits.core.models.wallets import Wallet
    from lnbits.core.wasm_ext.api.host import ExtensionHostAPI
    from lnbits.core.wasm_ext.storage import migrate_wasm_extension_database
    from lnbits.core.wasm_ext.wasm.config import parse_wasm_extension_config
    from lnbits.core.wasm_ext.wasm.invoke import _invoke_wasm_extension_export_sync
    from lnbits.core.wasm_ext.wasm.loader import load_wasm_extension
    from lnbits.helpers import sha256s
    from lnbits.settings import settings

    config = parse_wasm_extension_config(
        "liverooms", json.loads((ROOT / "config.json").read_text())
    )
    installed = InstallableExtension(
        id="liverooms",
        name=config.name,
        version=config.version,
        active=True,
        permissions=config.permissions,
    )
    await migrate_databases()
    await migrate_wasm_extension_database(installed)
    extension = load_wasm_extension("liverooms")
    limits = {
        k: v for k, v in settings.model_dump().items() if k.startswith("wasm_runtime_")
    }
    alice = ExtensionHostAPI("liverooms", config.permissions, user_id="alice")
    bob = ExtensionHostAPI("liverooms", config.permissions, user_id="bob")
    public = ExtensionHostAPI(
        "liverooms", config.permissions, owner_id=sha256s("alice"), context="event"
    )
    ownerless = ExtensionHostAPI("liverooms", config.permissions)
    loop = asyncio.get_running_loop()
    wallets = {
        f"wallet_{name}": Wallet(
            id=f"wallet_{name}",
            user=name,
            name=name,
            adminkey="test-admin",
            inkey="test-invoice",
        )
        for name in ["alice", "bob"]
    }
    payments = {}

    async def create_payment(wallet_id, invoice, *, extension_context):
        payment_hash = uuid4().hex + uuid4().hex
        payment = Payment(
            checking_id=payment_hash,
            payment_hash=payment_hash,
            wallet_id=wallet_id,
            amount=int(invoice.amount * 1000),
            fee=0,
            bolt11="test-invoice",
            extension="liverooms",
            extension_context=extension_context,
        )
        payments[payment_hash] = payment
        return payment

    async def call(export, data, api=alice, ok=True):
        result = await asyncio.to_thread(
            _invoke_wasm_extension_export_sync,
            extension,
            export,
            data,
            api,
            loop,
            "liverooms-host-test",
            limits,
        )
        assert result["ok"] is ok, result
        return result.get("data")

    with (
        patch(
            "lnbits.core.crud.wallets.get_wallet",
            AsyncMock(side_effect=lambda key: wallets.get(key)),
        ),
        patch(
            "lnbits.core.crud.wallets.get_wallets",
            AsyncMock(
                side_effect=lambda owner, **_: [
                    w for w in wallets.values() if w.user == owner
                ]
            ),
        ),
        patch("lnbits.core.services.payments.create_payment_request", create_payment),
        patch(
            "lnbits.core.crud.payments.get_standalone_payment",
            AsyncMock(side_effect=lambda key, **_: payments.get(key)),
        ),
    ):
        meta = await call("metadata", {})
        assert [w["id"] for w in meta["wallets"]] == ["wallet_alice"]
        request = {
            "title": "Component room",
            "description": "Test",
            "wallet": "wallet_alice",
            "price_sat": 100,
            "highlight_sat": 10,
            "broadcaster_id": "a" * 64,
            "broadcaster_relay": "https://euc1-1.relay.n0.iroh.link/",
            "audience_limit": 8,
        }
        await call("create-room", request, bob, ok=False)
        room = await call("create-room", request)
        await call("host-session", {"room_id": room["id"]}, bob, ok=False)
        assert await call("list-rooms", {}, bob) == []
        public_room = await call("get-room", {"room_id": room["id"]}, public)
        assert "wallet" not in public_room
        with TestCase().assertRaises(PermissionError):
            await call("get-room", {"room_id": room["id"]}, ownerless)
        hs = await call("host-session", {"room_id": room["id"]})
        owner = {
            "room_id": room["id"],
            "session_id": hs["session"]["id"],
            "token": hs["token"],
        }
        auth = {
            "room_id": room["id"],
            "session_id": "guest_000000001",
            "token": "b" * 64,
        }
        guest = await call(
            "join", {**auth, "name": "Anonymous viewer", "role": "host"}, public
        )
        assert guest["role"] == "viewer" and not guest["admitted"]
        await call("moderate", {**auth, "action": "end"}, public, ok=False)
        await call("authorize", auth, public, ok=False)
        invoice = await call(
            "create-purchase",
            {**auth, "kind": "admission", "action_id": "purchase_action_1"},
            public,
        )
        assert invoice["status"] == "pending"
        duplicate = await call(
            "create-purchase",
            {**auth, "kind": "admission", "action_id": "purchase_action_1"},
            public,
        )
        assert duplicate["id"] == invoice["id"] and len(payments) == 1
        payment = payments[invoice["payment_hash"]]
        payment.status = "success"
        event = {
            "extension": "liverooms",
            "walletId": "wallet_alice",
            "paymentHash": payment.payment_hash,
            "pending": False,
            "status": "success",
            "payment": json.loads(payment.model_dump_json()),
        }
        assert (await call("record-payment", event, public))["recorded"]
        assert (await call("record-payment", event, public))["recorded"]
        await call("start-room", {"room_id": room["id"]})
        assert (await call("authorize", auth, public))["session"]["admitted"]
        await call("request-speak", auth, public)
        await call(
            "moderate",
            {**owner, "action": "approve", "target": auth["session_id"]},
            public,
        )
        assert (await call("authorize", auth, public))["session"]["role"] == "speaker"
        await call(
            "moderate",
            {**owner, "action": "mute", "target": auth["session_id"]},
            public,
        )
        assert (await call("authorize", auth, public))["session"]["muted"]
        await call(
            "moderate",
            {**owner, "action": "kick", "target": auth["session_id"]},
            public,
        )
        await call("authorize", auth, public, ok=False)
        await call("record-payment", event, public)
        assert not (await call("session-status", auth, public))["session"]["admitted"]
        overview = await call("overview", {"room_id": room["id"]})
        assert overview["admission_sat"] == 100
        await check_routes(extension)
    print(
        "PASS: compiled component, real migrations/imports, owner isolation, "
        "anonymous routes, invoice binding, replay, moderation and revocation"
    )


async def check_routes(extension):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from lnbits.core.wasm_ext.routes.api import register_wasm_extension_api_routes

    app = FastAPI()
    register_wasm_extension_api_routes(app, extension)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        private = await client.get("/api/v1/ext/liverooms/rooms")
        assert private.status_code in (401, 403), private.text
        # A public request reaches owner-context validation instead of login.
        public = await client.get("/api/v1/ext/liverooms/room/missing_00001")
        assert public.status_code == 403 and "owner-context" in public.text, public.text


def main():
    with TemporaryDirectory(prefix="liverooms-host-") as temporary:
        data = Path(temporary)
        os.chdir(data)
        os.environ.update(
            LNBITS_DATA_FOLDER=str(data),
            LNBITS_WASM_EXTENSIONS_PATH=str(data / "wasm_extensions"),
            LNBITS_DATABASE_URL="",
            LNBITS_BACKEND_WALLET_CLASS="FakeWallet",
            LNBITS_ADMIN_UI="false",
            LNBITS_EXTENSIONS_DEFAULT_INSTALL="[]",
        )
        (data / "wasm_extensions").mkdir()
        (data / "wasm_extensions/liverooms").symlink_to(ROOT, target_is_directory=True)
        sys.path.insert(0, str(CORE))
        asyncio.run(check())


if __name__ == "__main__":
    main()
