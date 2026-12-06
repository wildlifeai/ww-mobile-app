import { useCallback, useEffect, useRef, useState } from 'react'
import { List, Switch } from 'react-native-paper'

import OfflinePrefetchService, { measureOfflineFiles, OfflineSizes } from '../services/OfflinePrefetchService'
import { firmwareKept, OfflineProject, offlineProjects, setFirmwareKept, setProjectKept } from '../services/offlineChoices'
import { logWarn } from '../utils/logger'

const UpdatesIcon = (props: any) => <List.Icon {...props} icon="chip" />
const ProjectIcon = (props: any) => <List.Icon {...props} icon="folder-outline" />
const TotalIcon = (props: any) => <List.Icon {...props} icon="harddisk" />

/** "0 B", "73 KB", "1.2 MB", "1.1 GB". */
export function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

interface SwitchItemProps {
    title: string
    bytes: number | undefined
    value: boolean
    onChange: (value: boolean) => void
    left: (props: any) => React.ReactNode
    testID: string
}

/** A Settings row with its size below the title and a switch on the right. */
const SwitchItem = ({ title, bytes, value, onChange, left, testID }: SwitchItemProps) => {
    const renderSwitch = useCallback(() => <Switch value={value} onValueChange={onChange} />, [value, onChange])
    return (
        <List.Item
            title={title}
            titleNumberOfLines={2}
            description={bytes === undefined ? undefined : formatSize(bytes)}
            left={left}
            right={renderSwitch}
            onPress={() => onChange(!value)}
            testID={testID}
        />
    )
}

/**
 * Settings, Offline (#345): what the phone keeps for use without a signal,
 * the latest camera software and each project's model and site photos, with
 * the space each takes and a total. A switch is applied at once: the
 * pre-download removes what is off and fetches what is on, and the sizes
 * follow. The rules are in `services/offlineChoices.ts`.
 */
export const OfflineSection = () => {
    const [firmware, setFirmware] = useState(true)
    const [projects, setProjects] = useState<OfflineProject[]>([])
    const [sizes, setSizes] = useState<OfflineSizes | null>(null)
    const mounted = useRef(true)

    const refresh = useCallback(async () => {
        try {
            const [keptFirmware, list] = await Promise.all([firmwareKept(), offlineProjects()])
            const measured = await measureOfflineFiles(list)
            if (!mounted.current) return
            setFirmware(keptFirmware)
            setProjects(list)
            setSizes(measured)
        } catch (e) {
            logWarn('[Settings] Could not read what the phone keeps offline:', e)
        }
    }, [])

    useEffect(() => {
        mounted.current = true
        refresh()
        const unsubscribe = OfflinePrefetchService.subscribe(() => { refresh() })
        return () => {
            mounted.current = false
            unsubscribe()
        }
    }, [refresh])

    const apply = useCallback(async (store: () => Promise<void>) => {
        try {
            await store()
        } catch (e) {
            logWarn('[Settings] Could not store the offline choice:', e)
        }
        OfflinePrefetchService.request('Settings, Offline')
        await OfflinePrefetchService.whenIdle()
        await refresh()
    }, [refresh])

    const changeFirmware = useCallback((kept: boolean) => {
        setFirmware(kept)
        apply(() => setFirmwareKept(kept))
    }, [apply])

    const changeProject = useCallback((projectId: string, kept: boolean) => {
        setProjects(list => list.map(p => (p.id === projectId ? { ...p, kept } : p)))
        apply(() => setProjectKept(projectId, kept))
    }, [apply])

    return (
        <List.Section>
            <List.Subheader>Offline</List.Subheader>
            <SwitchItem
                title="Software updates"
                bytes={sizes?.firmware}
                value={firmware}
                onChange={changeFirmware}
                left={UpdatesIcon}
                testID="offline-software-updates"
            />
            {projects.map(project => (
                <ProjectItem key={project.id} project={project} bytes={sizes?.projects[project.id] ?? (sizes ? 0 : undefined)} onChange={changeProject} />
            ))}
            <List.Item
                title="Total"
                description={sizes ? formatSize(sizes.total) : undefined}
                left={TotalIcon}
                testID="offline-total"
            />
        </List.Section>
    )
}

const ProjectItem = ({ project, bytes, onChange }: {
    project: OfflineProject
    bytes: number | undefined
    onChange: (projectId: string, kept: boolean) => void
}) => {
    const change = useCallback((kept: boolean) => onChange(project.id, kept), [onChange, project.id])
    return (
        <SwitchItem
            title={project.name}
            bytes={bytes}
            value={project.kept}
            onChange={change}
            left={ProjectIcon}
            testID={`offline-project-${project.id}`}
        />
    )
}
