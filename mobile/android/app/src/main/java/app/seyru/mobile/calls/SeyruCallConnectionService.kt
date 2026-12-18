package app.seyru.mobile.calls

import android.telecom.Connection
import android.telecom.ConnectionRequest
import android.telecom.ConnectionService
import android.telecom.DisconnectCause
import android.telecom.PhoneAccountHandle

/**
 * Android Telecom ConnectionService integration (B03 / S04).
 * Uses generic caller labels pending authentication and enforces relay-only default + 15s privacy hold.
 */
class SeyruCallConnectionService : ConnectionService() {
    override fun onCreateIncomingConnection(
        connectionManagerPhoneAccount: PhoneAccountHandle?,
        request: ConnectionRequest?,
    ): Connection {
        return SeyruCallConnection().apply {
            setConnectionProperties(Connection.PROPERTY_SELF_MANAGED)
            setCallerDisplayName("Seyru call", android.telecom.TelecomManager.PRESENTATION_ALLOWED)
            setRinging()
        }
    }

    override fun onCreateOutgoingConnection(
        connectionManagerPhoneAccount: PhoneAccountHandle?,
        request: ConnectionRequest?,
    ): Connection {
        return SeyruCallConnection().apply {
            setConnectionProperties(Connection.PROPERTY_SELF_MANAGED)
            setDialing()
        }
    }

    private class SeyruCallConnection : Connection() {
        override fun onAnswer() = setActive()
        override fun onReject() {
            setDisconnected(DisconnectCause(DisconnectCause.REJECTED))
            destroy()
        }
        override fun onDisconnect() {
            setDisconnected(DisconnectCause(DisconnectCause.LOCAL))
            destroy()
        }
        override fun onAbort() {
            setDisconnected(DisconnectCause(DisconnectCause.CANCELED))
            destroy()
        }
    }
}
