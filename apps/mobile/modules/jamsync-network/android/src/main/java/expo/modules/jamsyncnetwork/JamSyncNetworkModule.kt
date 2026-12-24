package expo.modules.jamsyncnetwork

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Lists usable IPv4 LAN addresses across every active interface. expo-network
 * only reads ConnectivityManager's activeNetwork, which on a phone sharing an
 * Android hotspot is mobile data (or missing), not the hotspot interface.
 */
class JamSyncNetworkModule : Module() {
  private var boundNetwork: Network? = null

  override fun definition() = ModuleDefinition {
    Name("JamSyncNetwork")

    AsyncFunction("getLocalAddressesAsync") {
      listLocalAddresses()
    }

    AsyncFunction("bindToWifiAsync") { hostAddresses: List<String> ->
      bindProcessToWifi(hostAddresses)
    }

    AsyncFunction("unbindNetworkAsync") {
      unbindProcessNetwork()
    }
  }

  private data class WifiCandidate(val network: Network, val prefixes: Set<String>)

  private fun prefix24(value: String?): String? {
    if (value == null) return null
    val parts = value.trim().split(".")
    if (parts.size != 4) return null
    val numbers = parts.map { it.toIntOrNull() ?: return null }
    if (numbers.any { it < 0 || it > 255 }) return null
    return "${numbers[0]}.${numbers[1]}.${numbers[2]}"
  }

  private fun connectivityManager(): ConnectivityManager? {
    return try {
      appContext.reactContext?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    } catch (_: Exception) {
      null
    }
  }

  /**
   * Pins this process's sockets to the Wi-Fi network that reaches the host,
   * instead of letting Android prefer mobile data. When hostAddresses are
   * known, a Wi-Fi network sharing a /24 with one of them is preferred so
   * unrelated Wi-Fi networks (for example Wi-Fi Direct) are not picked. If
   * there is no suitable Wi-Fi network (for example when this phone is the
   * hotspot owner), any previous binding is released so local routes work.
   */
  private fun bindProcessToWifi(hostAddresses: List<String>): Boolean {
    val manager = connectivityManager() ?: return false
    val networks = try {
      manager.allNetworks
    } catch (_: Exception) {
      emptyArray()
    }
    val candidates = networks.mapNotNull { network ->
      try {
        val capabilities = manager.getNetworkCapabilities(network) ?: return@mapNotNull null
        if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return@mapNotNull null
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return@mapNotNull null
        val properties = manager.getLinkProperties(network) ?: return@mapNotNull null
        val prefixes = properties.linkAddresses.mapNotNull { link ->
          val address = link.address as? Inet4Address ?: return@mapNotNull null
          if (address.isLoopbackAddress || address.isLinkLocalAddress) return@mapNotNull null
          prefix24(address.hostAddress)
        }.toSet()
        if (prefixes.isEmpty()) return@mapNotNull null
        WifiCandidate(network, prefixes)
      } catch (_: Exception) {
        null
      }
    }
    if (candidates.isEmpty()) {
      unbindProcessNetwork()
      Log.i(TAG, "No Wi-Fi network available for guest binding")
      return false
    }
    val hostPrefixes = hostAddresses.mapNotNull { prefix24(it) }.toSet()
    val matching = candidates.firstOrNull { candidate ->
      candidate.prefixes.any { hostPrefixes.contains(it) }
    }
    val active = try {
      manager.activeNetwork
    } catch (_: Exception) {
      null
    }
    val chosen = matching ?: candidates.firstOrNull { it.network == active } ?: candidates.first()
    return try {
      val bound = manager.bindProcessToNetwork(chosen.network)
      if (bound) {
        boundNetwork = chosen.network
        Log.i(TAG, "Bound to Wi-Fi ${chosen.prefixes} for host $hostPrefixes")
      } else {
        boundNetwork = null
        Log.w(TAG, "bindProcessToNetwork returned false for ${chosen.prefixes}")
      }
      bound
    } catch (e: Exception) {
      boundNetwork = null
      Log.w(TAG, "bindProcessToNetwork failed", e)
      false
    }
  }

  private fun unbindProcessNetwork() {
    boundNetwork = null
    try {
      connectivityManager()?.bindProcessToNetwork(null)
    } catch (_: Exception) {
      // Ignore teardown or permission races.
    }
  }

  private fun listLocalAddresses(): List<Map<String, String>> {
    val result = mutableListOf<Map<String, String>>()
    val interfaces = try {
      NetworkInterface.getNetworkInterfaces()
    } catch (_: Exception) {
      null
    } ?: return result

    for (networkInterface in interfaces) {
      val name = networkInterface.name ?: continue
      val lower = name.lowercase()
      if (lower == "lo" || lower.startsWith("rmnet") || lower.startsWith("ccmni") || lower.startsWith("tun")) {
        continue
      }
      if (!networkInterface.isUp) continue
      val addresses = try {
        networkInterface.inetAddresses
      } catch (_: Exception) {
        continue
      }
      for (address in addresses) {
        if (address !is Inet4Address) continue
        if (address.isLoopbackAddress || address.isLinkLocalAddress || address.isAnyLocalAddress || address.isMulticastAddress) continue
        val host = address.hostAddress ?: continue
        if (host.startsWith("127.") || host.startsWith("169.254.")) continue
        result.add(mapOf("interfaceName" to name, "address" to host))
      }
    }
    return result
  }

  companion object {
    private const val TAG = "JamSyncNetwork"
  }
}
