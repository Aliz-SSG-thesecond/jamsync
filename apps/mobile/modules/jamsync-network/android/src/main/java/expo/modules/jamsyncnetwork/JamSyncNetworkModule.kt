package expo.modules.jamsyncnetwork

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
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

  private data class InterfaceRoles(
    val stationWifi: Set<String>,
    val cellular: Set<String>,
  )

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
   * Asks ConnectivityManager which interfaces belong to cellular networks and
   * which are managed Wi-Fi station networks. Any remaining Wi-Fi-like
   * interface (wlan0 while tethering, ap0, swlan0, softap0, ...) is an access
   * point / hotspot. This avoids depending on vendor interface names and
   * reliably excludes carrier interfaces such as v4-rmnet_data* or pdp*.
   */
  private fun classifyNetworks(manager: ConnectivityManager?): InterfaceRoles {
    val stationWifi = mutableSetOf<String>()
    val cellular = mutableSetOf<String>()
    if (manager == null) return InterfaceRoles(stationWifi, cellular)
    val networks = try {
      manager.allNetworks
    } catch (_: Exception) {
      emptyArray()
    }
    for (network in networks) {
      try {
        val capabilities = manager.getNetworkCapabilities(network) ?: continue
        val properties = manager.getLinkProperties(network) ?: continue
        val name = properties.interfaceName?.lowercase() ?: continue
        if (name.isEmpty()) continue
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
          cellular.add(name)
          continue
        }
        if (
          capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
          !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        ) {
          val localOnly = Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_LOCAL_NETWORK)
          if (!localOnly) stationWifi.add(name)
        }
      } catch (_: Exception) {
        // Network list can change while iterating; ignore this entry.
      }
    }
    return InterfaceRoles(stationWifi, cellular)
  }

  private fun interfaceRole(name: String, roles: InterfaceRoles): String? {
    val lower = name.lowercase()
    if (lower in roles.cellular) return null
    if (EXCLUDED_INTERFACE_PREFIXES.any { lower.startsWith(it) }) return null
    if (lower in roles.stationWifi) return "wifi"
    if (WIFI_LIKE_INTERFACE.containsMatchIn(lower)) return "hotspot"
    return "other"
  }

  /**
   * Pins this process's sockets to the Wi-Fi network that reaches the host,
   * instead of letting Android prefer mobile data. When hostAddresses are
   * known, a Wi-Fi network sharing a /24 with one of them is required so an
   * unrelated Wi-Fi network (for example Wi-Fi Direct) is never picked.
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
    val chosen = if (hostPrefixes.isNotEmpty()) {
      matching
    } else {
      val active = try {
        manager.activeNetwork
      } catch (_: Exception) {
        null
      }
      matching ?: candidates.firstOrNull { it.network == active } ?: candidates.first()
    }
    if (chosen == null) {
      unbindProcessNetwork()
      Log.i(TAG, "No Wi-Fi network matched host $hostPrefixes; keeping system routing")
      return false
    }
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
    val roles = classifyNetworks(connectivityManager())

    for (networkInterface in interfaces) {
      val name = networkInterface.name ?: continue
      val role = interfaceRole(name, roles) ?: continue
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
        result.add(
          mapOf(
            "interfaceName" to name,
            "address" to host,
            "role" to role,
          ),
        )
      }
    }
    return result
  }

  companion object {
    private const val TAG = "JamSyncNetwork"

    /** Carrier, loopback, tunnel and peer-to-peer interfaces never host LAN traffic. */
    private val EXCLUDED_INTERFACE_PREFIXES = listOf(
      "lo",
      "rmnet",
      "ccmni",
      "tun",
      "pdp",
      "v4-",
      "p2p",
      "dummy",
      "ifb",
      "sit",
      "ip6tnl",
      "gre",
      "ppp",
    )

    private val WIFI_LIKE_INTERFACE = Regex("^(wlan|wifi|ap|swlan|softap|wigig)\\d*$")
  }
}
