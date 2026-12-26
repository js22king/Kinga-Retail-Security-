"""AWS IoT Core over MQTT with the box's X.509 certificate (mTLS, TLS 1.3 only)."""
from __future__ import annotations

import json
import logging
import ssl
from typing import Callable

from .config import IotConfig

log = logging.getLogger("kinga.iot")


def tls_context(cfg: IotConfig) -> ssl.SSLContext:
    ctx = ssl.create_default_context(ssl.Purpose.SERVER_AUTH, cafile=cfg.ca_file)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(cfg.cert_file, cfg.key_file)
    return ctx


class IotClient:
    def __init__(self, cfg: IotConfig, on_command: Callable[[bytes], str], command_topic: str, status_topic: str):
        import paho.mqtt.client as mqtt
        self.cfg, self.on_command, self.command_topic = cfg, on_command, command_topic
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=cfg.thing_name, protocol=mqtt.MQTTv311)
        self.client.tls_set_context(tls_context(cfg))
        # Last Will: the cloud learns the box dropped off even if it loses power.
        self.client.will_set(status_topic, json.dumps({"state": "offline"}), qos=1, retain=False)
        self.client.on_connect = self._connected
        self.client.on_message = self._message
        self.client.reconnect_delay_set(1, 60)
        self.status_topic = status_topic

    def _connected(self, client, _userdata, _flags, reason, _props=None):
        if getattr(reason, "is_failure", False):
            log.error("IoT connect refused: %s", reason)
            return
        client.subscribe(self.command_topic, qos=1)
        client.publish(self.status_topic, json.dumps({"state": "online"}), qos=1)
        log.info("connected to IoT Core, listening on %s", self.command_topic)

    def _message(self, _client, _userdata, msg):
        result = self.on_command(msg.payload)
        log.info("command on %s: %s", msg.topic, result)

    def start(self):
        self.client.connect(self.cfg.endpoint, self.cfg.port, keepalive=60)
        self.client.loop_start()

    def publish(self, topic: str, payload: dict):
        info = self.client.publish(topic, json.dumps(payload, separators=(",", ":")), qos=1)
        if info.rc != 0:
            log.warning("publish to %s queued (rc=%s)", topic, info.rc)

    def stop(self):
        self.client.loop_stop()
        self.client.disconnect()
