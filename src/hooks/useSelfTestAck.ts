import { useEffect, useRef } from 'react'

import { acknowledgeSelfTest, needsSelfTestAck, SelfTestAckSession } from '../ble/workflows/selfTestAck'

/**
 * Acknowledge the self-test reading a screen is showing, once, when it carries
 * a bit the BLE processor keeps until reported (bit 12, "Settings file
 * damaged", BLE 0.30.64 on; #589). See `ble/workflows/selfTestAck.ts`.
 *
 * Sent after the screen has rendered the reading, since an effect runs after
 * the render that shows it, and only once for that reading: not on another
 * render, a new session object, a reconnect or a wake. Setting `bits` to null
 * (no reading shown, as when the Device Check starts again) lets the next
 * reading be acknowledged in its turn. A reading shown while disconnected is
 * acknowledged when the session comes back.
 *
 * It runs in the background and changes nothing on screen: the warning stays
 * for the rest of the visit (Victor, 30 November 2026). The outcome and the
 * camera's reading after the clear go to the log.
 */
export const useSelfTestAck = ({
    session,
    bits,
    bleVersion,
}: {
    /** Null while the camera is not connected. */
    session: SelfTestAckSession | null
    /** The reading on screen, or null when none is shown. */
    bits: number | null
    /** The camera's `ver` reading; null or unknown makes the ack ask for one. */
    bleVersion: string | null | undefined
}) => {
    const sentFor = useRef<number | null>(null)

    useEffect(() => {
        if (bits === null) {
            sentFor.current = null
            return
        }
        if (!session || sentFor.current === bits || !needsSelfTestAck(bits)) return
        sentFor.current = bits
        // Never throws; it logs what came of it
        acknowledgeSelfTest(session, bits, bleVersion)
    }, [session, bits, bleVersion])
}
