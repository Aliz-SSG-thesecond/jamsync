package expo.modules.jamsyncnetwork

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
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

    AsyncFunction("bindToWifiAsync") {
      bindProcessToWifi()
    }

    AsyncFunction("unbindNetworkAsync") {
      unbindProcessNetwork()
    }
  }

  private fun connectivityManager(): ConnectivityManager? {
    return try {
      appContext.reactContext?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    } catch (_: Exception) {
      null
    }
  }

  /**
   * Pins this process's sockets to the Wi-Fi network that reaches a host
   * hotspot, instead of letting Android prefer mobile data. If there is no
   * suitable Wi-Fi network (for example when this phone is the hotspot owner),
   * any previous binding is released so local routes keep working.
   */
  private fun bindProcessToWifi(): Boolean {
    val manager = connectivityManager() ?: return false
    val networks = try {
      manager.allNetworks
    } catch (_: Exception) {
      emptyArray()
    }
    val candidates = networks.filter { network ->
      try {
        val capabilities = manager.getNetworkCapabilities(network) ?: return@filter false
        if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return@filter false
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return@filter false
        val properties = manager.getLinkProperties(network) ?: return@filter false
        properties.linkAddresses.any { it.address is Inet4Address && !it.address.isLoopbackAddress }
      } catch (_: Exception) {
        false
      }
    }
    if (candidates.isEmpty()) {
      unbindProcessNetwork()
      return false
    }
    val active = try {
      manager.activeNetwork
    } catch (_: Exception) {
      null
    }
    val chosen = candidates.firstOrNull { it == active } ?: candidates.first()
    return try {
      val bound = manager.bindProcessToNetwork(chosen)
      if (bound) boundNetwork = chosen else boundNetwork = null
      bound
    } catch (_: Exception) {
      boundNetwork = null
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
}
