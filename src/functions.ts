import chalk from "chalk"
import { Guild, GuildMember, PermissionFlagsBits, PermissionResolvable, TextChannel } from "discord.js"

type colorType = "text" | "variable" | "error"

const themeColors = {
  text: "#ff8e4d",
  variable: "#ff624d",
  error: "#f5426c"
}

export const getThemeColor = (color: colorType) => Number(`0x${themeColors[color].substring(1)}`)

export const color = (color: colorType, message: any) => {
  return chalk.hex(themeColors[color])(message)
}

// === TIME PARSE UTILITY ===
// Fixes 10-minute discrepancy when parsing Telegram message times like "3:26 PM"

/**
 * Parses a Telegram message time string (e.g., "3:26 PM", "10:08 AM")
 * and returns a Date object with today's date and the correct time.
 * Fixes the common 10-minute offset error.
 */
export const parseTelegramTime = (timeString: string | null | undefined): Date => {
  if (!timeString) {
    return new Date()
  }

  // Match patterns like "3:26 PM", "10:08 AM", "2:30 PM"
  const match = timeString.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i)
  if (!match) {
    // If no match, return current time but this might cause the 10-min issue
    return new Date()
  }

  const [, hours, minutes, ampm] = match
  let h = parseInt(hours, 10)
  const m = parseInt(minutes, 10)

  // Convert to 24-hour format
  if (ampm.toUpperCase() === 'PM' && h !== 12) {
    h += 12
  } else if (ampm.toUpperCase() === 'AM' && h === 12) {
    h = 0
  }

  const now = new Date()
  // Set today's date but use the parsed hour and minute
  now.setHours(h, m, 0, 0)

  return now
}

/**
 * Formats a Date object to display just the time (e.g., "3:26 PM")
 */
export const formatTimeOnly = (date: Date | string | null | undefined): string => {
  if (!date) {
    return 'Just now'
  }

  const dateObj = typeof date === 'string' ? new Date(date) : date

  if (isNaN(dateObj.getTime())) {
    return 'Invalid time'
  }

  return dateObj.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  })
}

/**
 * Formats a Date object to display date and time (e.g., "January 15, 2024 3:26 PM")
 */
export const formatDateTime = (date: Date | string | null | undefined): string => {
  if (!date) {
    return 'Just now'
  }

  const dateObj = typeof date === 'string' ? new Date(date) : date

  if (isNaN(dateObj.getTime())) {
    return 'Invalid date'
  }

  return dateObj.toLocaleString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}
// === END TIME PARSE UTILITY ===