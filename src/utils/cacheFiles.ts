import * as FileSystem from 'expo-file-system/legacy'

export interface CachedFile {
    name: string
    size: number
}

/**
 * The files directly in a cache directory, with their sizes in bytes, for
 * Settings, Offline (#345). Empty when the directory does not exist yet.
 * Subdirectories are left out.
 */
export async function filesIn(dir: string): Promise<CachedFile[]> {
    const info = await FileSystem.getInfoAsync(dir)
    if (!info.exists) return []
    const names = await FileSystem.readDirectoryAsync(dir)
    const files = await Promise.all(names.map(async (name): Promise<CachedFile | null> => {
        const file = await FileSystem.getInfoAsync(dir + name)
        if (!file.exists || file.isDirectory) return null
        return { name, size: file.size ?? 0 }
    }))
    return files.filter((file): file is CachedFile => file !== null)
}

/** The bytes the files take together. */
export const totalSize = (files: CachedFile[]): number => files.reduce((sum, file) => sum + file.size, 0)
