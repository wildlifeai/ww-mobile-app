import { Platform } from 'react-native'
import DocumentPicker from 'react-native-document-picker'
import * as FileSystem from 'expo-file-system/legacy'

import FirmwareService from './FirmwareService'
import { logError } from '../utils/logger'

/** An AI processor image picked on the phone, read into memory for the transfer */
export interface AiImageFile {
    /** Where its bytes were read from: a cache copy on Android */
    uri: string
    /** Its name on the phone, which is not the name it gets on the card */
    name: string
    bytes: Uint8Array
}

/**
 * Lets the engineer pick an AI processor image (`.img`) from the phone, for a
 * test build that is not in the catalogue, as `pickBleFirmwareFile` does for a
 * Bluetooth package. Android hands back a content URI the file system cannot
 * read, so the file is copied into the cache first. Null when the picker is
 * cancelled. `utils/aiImage.ts` says what the bytes are.
 */
export async function pickAiImageFile(): Promise<AiImageFile | null> {
    let picked
    try {
        ;[picked] = await DocumentPicker.pick({
            type: Platform.select({ ios: ['public.data'], android: [DocumentPicker.types.allFiles] }),
        })
    } catch (err) {
        if (DocumentPicker.isCancel(err)) return null
        throw err
    }
    const name = picked.name || 'output.img'
    let uri = picked.uri
    if (Platform.OS === 'android') {
        uri = `${FileSystem.cacheDirectory ?? ''}ai_image_${Date.now()}.img`
        await FileSystem.copyAsync({ from: picked.uri, to: uri })
    }
    try {
        return { uri, name, bytes: await FirmwareService.readFirmwareAsBytes(uri) }
    } catch (err) {
        if (Platform.OS === 'android') await FileSystem.deleteAsync(uri, { idempotent: true }).catch(logError)
        throw err
    }
}

/** Deletes the cache copy an Android pick made; nothing to do on iOS */
export async function discardAiImageFile(file: AiImageFile): Promise<void> {
    if (Platform.OS !== 'android') return
    await FileSystem.deleteAsync(file.uri, { idempotent: true }).catch(logError)
}
